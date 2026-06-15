'use strict';

// AudioSessionService — the single owner of the streaming session.
//
// All lifecycle logic (join / leave / source hot-swap / disconnect cleanup)
// lives here, exactly once. The slash commands and the web UI are thin
// adapters over this service, and every operation runs through a promise
// queue so concurrent commands (Discord + web UI) can never interleave
// mid-transition and corrupt state.
//
// Status: idle → starting → streaming ⇄ swapping → stopping → idle
//         'connected' = in a voice channel with no live capture
//         (a hot-swap failed; /source again recovers, /leave exits).

const {
  joinVoiceChannel,
  entersState,
  VoiceConnectionStatus,
} = require('@discordjs/voice');
const { state } = require('../bot/client');
const { CaptureSession } = require('../audio/capture');
const { BYTES_PER_MS, waitForReady, attachCaptureToConnection } = require('../audio/pipeline');

class AudioSessionService {
  constructor() {
    this._queue = Promise.resolve();
    this._status = 'idle';
    this._subscription = null;
    this._notify = null;   // per-session callback for mid-stream capture errors
    this._stats = null;            // live-buffer stats for the current stream
    this._streamStartedAt = null;  // ms timestamp of the current stream's start
  }

  get status() {
    return this._status;
  }

  // Live stream health for /status. Returns null when not streaming.
  getHealth() {
    if (!state.player || !this._stats) return null;
    return {
      bufferedMs: Math.round(this._stats.queuedBytes / BYTES_PER_MS),
      droppedMs:  Math.round(this._stats.droppedBytesTotal / BYTES_PER_MS),
      uptimeMs:   this._streamStartedAt ? Date.now() - this._streamStartedAt : 0,
    };
  }

  // Serialize every state transition. Each operation starts only after the
  // previous one has fully settled, whether it succeeded or failed.
  _enqueue(fn) {
    const run = this._queue.then(fn);
    this._queue = run.then(() => undefined, () => undefined);
    return run;
  }

  /**
   * Join a voice channel and start streaming the selected source.
   * `notify(err)` is called (at most once) if the capture dies mid-stream.
   */
  join(channel, { notify } = {}) {
    return this._enqueue(async () => {
      if (!state.targetPid) {
        throw new Error('No audio source selected. Use /source first.');
      }

      this._status = 'starting';
      try {
        await this._teardownLocked();
        this._status = 'starting';

        // Connect first, then start capture once the connection is Ready —
        // capturing earlier would just pile up stale audio during the handshake.
        const connection = joinVoiceChannel({
          channelId: channel.id,
          guildId: channel.guild.id,
          adapterCreator: channel.guild.voiceAdapterCreator,
          selfDeaf: false,
          selfMute: false,
        });

        await waitForReady(connection); // destroys the connection itself on timeout

        let capture;
        try {
          capture = await this._startCapture(state.targetPid);
        } catch (err) {
          try { connection.destroy(); } catch (_) {}
          throw err;
        }

        const { player, subscription, stats } = attachCaptureToConnection(connection, capture.stream);

        state.connection = connection;
        state.player = player;
        state.capture = capture;
        this._subscription = subscription;
        this._stats = stats;
        this._streamStartedAt = Date.now();
        this._notify = typeof notify === 'function' ? notify : null;
        this._wireConnection(connection);

        this._status = 'streaming';
      } catch (err) {
        this._status = 'idle';
        throw err;
      }
    });
  }

  /** Stop streaming and leave the voice channel. */
  leave() {
    return this._enqueue(async () => {
      if (!state.connection && !state.capture) {
        throw new Error('Not connected to a voice channel.');
      }
      this._status = 'stopping';
      await this._teardownLocked();
    });
  }

  /**
   * Select the audio source. Hot-swaps the live capture when already in a
   * voice channel, otherwise just remembers the target for the next join.
   * Returns { swapped }.
   */
  setTarget(pid, name, { notify } = {}) {
    return this._enqueue(async () => {
      const connection = state.connection;
      const joined = connection != null &&
        connection.state.status !== VoiceConnectionStatus.Destroyed;

      if (!joined) {
        state.targetPid = pid;
        state.targetName = name;
        return { swapped: false };
      }

      this._status = 'swapping';
      try {
        try { state.player?.stop(); } catch (_) {}
        try { this._subscription?.unsubscribe(); } catch (_) {}
        this._subscription = null;

        const old = state.capture;
        state.capture = null;
        state.player = null;
        if (old) await old.stop(); // resolves even if the helper already exited

        state.targetPid = pid;
        state.targetName = name;

        const capture = await this._startCapture(pid);
        const { player, subscription, stats } = attachCaptureToConnection(connection, capture.stream);

        state.capture = capture;
        state.player = player;
        this._subscription = subscription;
        this._stats = stats;
        this._streamStartedAt = Date.now();
        if (typeof notify === 'function') this._notify = notify;

        this._status = 'streaming';
        return { swapped: true };
      } catch (err) {
        // Still in the channel, but with no live capture. Another /source
        // recovers; /leave exits cleanly.
        this._status = 'connected';
        throw err;
      }
    });
  }

  /** Unconditional teardown (graceful shutdown). Never throws. */
  destroy() {
    return this._enqueue(() => this._teardownLocked()).catch(() => {});
  }

  // ── internals ──────────────────────────────────────────────────────────────

  // Spawn the helper and resolve only once it confirms 'Capture started'
  // (or reject on first error / 5 s timeout). The error listener attached
  // here stays for the session's lifetime: before confirmation it fails the
  // startup, afterwards it routes to the mid-stream error handler.
  async _startCapture(pid) {
    const session = new CaptureSession();
    session.on('status', msg => console.log('[capture]', msg));

    let confirmed = false;
    let startupReject = () => {};
    session.on('error', err => {
      if (!confirmed) return startupReject(err);
      this._handleCaptureError(session, err);
    });

    try {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error('Capture start timed out after 5 s')), 5000);
        startupReject = err => { clearTimeout(timer); reject(err); };
        session.on('status', msg => {
          if (!confirmed && msg.includes('Capture started')) {
            confirmed = true;
            clearTimeout(timer);
            resolve();
          }
        });
        try {
          session.start(pid);
        } catch (err) {
          clearTimeout(timer);
          reject(err);
        }
      });
    } catch (err) {
      await session.stop();
      throw err;
    }

    return session;
  }

  _handleCaptureError(session, err) {
    if (state.capture !== session) return; // superseded session — stale noise
    console.error('[capture]', err.message);

    const notify = this._notify;
    this._notify = null;

    this._enqueue(async () => {
      if (state.capture !== session) return;
      await this._teardownLocked();
    }).catch(() => {});

    if (notify) {
      try { notify(err); } catch (_) {}
    }
  }

  _wireConnection(connection) {
    // Distinguish a recoverable disconnect (channel move, brief network drop —
    // the connection re-enters Signalling/Connecting by itself) from a real
    // one (kicked, channel deleted), which needs a full teardown.
    connection.on(VoiceConnectionStatus.Disconnected, async () => {
      if (state.connection !== connection) return;
      try {
        await Promise.race([
          entersState(connection, VoiceConnectionStatus.Signalling, 5_000),
          entersState(connection, VoiceConnectionStatus.Connecting, 5_000),
        ]);
        console.log('[voice] Disconnected — reconnecting…');
      } catch {
        if (state.connection !== connection) return;
        console.log('[voice] Hard disconnect — cleaning up');
        this._enqueue(async () => {
          if (state.connection !== connection) return;
          await this._teardownLocked();
        }).catch(() => {});
      }
    });

    // Safety net: if the connection is destroyed outside our teardown path,
    // release the capture process and state with it.
    connection.on(VoiceConnectionStatus.Destroyed, () => {
      if (state.connection !== connection) return;
      this._enqueue(async () => {
        if (state.connection !== connection) return;
        await this._teardownLocked();
      }).catch(() => {});
    });
  }

  async _teardownLocked() {
    const connection = state.connection;
    const capture = state.capture;

    try { state.player?.stop(); } catch (_) {}
    try { this._subscription?.unsubscribe(); } catch (_) {}
    this._subscription = null;
    this._notify = null;
    this._stats = null;
    this._streamStartedAt = null;

    // Clear state before destroying so the Destroyed handler's guard
    // recognizes this as our own teardown and doesn't re-enter.
    state.connection = null;
    state.player = null;
    state.capture = null;

    if (capture) await capture.stop();
    if (connection && connection.state.status !== VoiceConnectionStatus.Destroyed) {
      try { connection.destroy(); } catch (_) {}
    }

    this._status = 'idle';
  }
}

// Single shared instance — the only writer to the session state.
const session = new AudioSessionService();

module.exports = { session };
