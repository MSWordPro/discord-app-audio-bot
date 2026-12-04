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
//         'waiting'   = the source app exited; still in the channel, polling
//         for a process with the same exe name and re-attaching when it is
//         back (gives up and leaves after WAIT_LIMIT_MS).

const {
  joinVoiceChannel,
  entersState,
  VoiceConnectionStatus,
} = require('@discordjs/voice');
const { state } = require('../bot/client');
const { CaptureSession, listProcesses } = require('../audio/capture');
const { BYTES_PER_MS, waitForReady, attachCaptureToConnection } = require('../audio/pipeline');
const localQuiet = require('../audio/local-quiet');

const WAIT_POLL_MS  = 2_000;
const WAIT_LIMIT_MS = 10 * 60_000;

// Pick the process to re-attach to among same-named candidates. Prefer one
// that is playing audio, then one with a window (for multi-process apps the
// windowed one is the root of the tree that loopback captures).
function chooseCandidate(procs) {
  if (procs.length === 0) return null;
  const pool = procs.some(p => p.audio) ? procs.filter(p => p.audio) : procs;
  return pool.find(p => p.title) ?? (pool.length === 1 ? pool[0] : null);
}

async function connectToChannel(channel) {
  const connection = joinVoiceChannel({
    channelId: channel.id,
    guildId: channel.guild.id,
    adapterCreator: channel.guild.voiceAdapterCreator,
    selfDeaf: false,
    selfMute: false,
  });
  await waitForReady(connection); // destroys the connection itself on timeout
  return connection;
}

class AudioSessionService {
  constructor({
    findProcesses = listProcesses,
    attach = attachCaptureToConnection,
    connect = connectToChannel,
    pollMs = WAIT_POLL_MS,
    waitLimitMs = WAIT_LIMIT_MS,
  } = {}) {
    this._findProcesses = findProcesses;
    this._attach = attach;
    this._connect = connect;
    this._pollMs = pollMs;
    this._waitLimitMs = waitLimitMs;
    this._waiter = null;           // { timer, deadline } while status === 'waiting'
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
        const connection = await this._connect(channel); // destroys itself on timeout

        // Anything failing from here on must release what was started: a
        // leaked capture keeps the app turned down on this PC ("Silent on
        // this PC") and a leaked connection leaves the bot sitting in voice.
        let capture = null;
        let wired;
        try {
          capture = await this._startCapture(state.targetPid);
          wired = this._attach(connection, capture.stream);
        } catch (err) {
          if (capture) await capture.stop().catch(() => {});
          try { connection.destroy(); } catch (_) {}
          throw err;
        }

        const { player, subscription, stats } = wired;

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
  setTarget(pid, name, { notify, exe } = {}) {
    return this._enqueue(async () => {
      const connection = state.connection;
      const joined = connection != null &&
        connection.state.status !== VoiceConnectionStatus.Destroyed;

      this._stopWaiting();
      if (exe !== undefined) state.targetExe = exe || null;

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

        await this._attachLocked(connection, pid);
        if (typeof notify === 'function') this._notify = notify;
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
    session.on('status', msg => {
      // "Quiet on this PC" bookkeeping (see audio/local-quiet.js)
      const duck = /^LOCAL_DUCK (.+)\|([\d.]+)$/.exec(msg);
      if (!duck) return console.log('[capture]', msg);
      const [, exe, level] = duck;
      localQuiet.onDuckStarted(exe, Number(level));
      session.once('close', () => localQuiet.onDuckEnded(exe));
      console.log(`[capture] ${exe} turned down on this PC while streaming (Discord still gets full volume).`);
    });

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
          session.start(pid, false, localQuiet.captureArgs(state.targetExe));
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
    if (state.capture !== session || session._handled) return; // stale or already handled
    session._handled = true;
    console.error('[capture]', err.message);

    // The source app closed (or restarted). Stay in the channel and wait for
    // it to come back rather than dropping everyone's stream.
    const exited = /target process exited/i.test(err.message);
    if (exited && state.targetExe && state.connection) {
      this._enqueue(async () => {
        if (state.capture !== session) return;
        this._detachCaptureLocked();
        state.targetPid = null;
        this._startWaiting();
      }).catch(() => {});
      return;
    }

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

  // Start capture on `pid` and wire it into the existing connection.
  async _attachLocked(connection, pid) {
    const capture = await this._startCapture(pid);
    let wired;
    try {
      wired = this._attach(connection, capture.stream);
    } catch (err) {
      await capture.stop().catch(() => {}); // never leave a capture (and its duck) running
      throw err;
    }
    const { player, subscription, stats } = wired;
    state.capture = capture;
    state.player = player;
    this._subscription = subscription;
    this._stats = stats;
    this._streamStartedAt = Date.now();
    this._status = 'streaming';
  }

  // Stop the current capture/player but keep the voice connection.
  _detachCaptureLocked() {
    try { state.player?.stop(); } catch (_) {}
    try { this._subscription?.unsubscribe(); } catch (_) {}
    const old = state.capture;
    this._subscription = null;
    this._stats = null;
    this._streamStartedAt = null;
    state.player = null;
    state.capture = null;
    if (old) old.stop().catch?.(() => {});
  }

  /** While waiting: { exe, remainingMs }. Otherwise null. */
  getWaiting() {
    if (!this._waiter) return null;
    return { exe: state.targetExe, remainingMs: Math.max(0, this._waiter.deadline - Date.now()) };
  }

  _startWaiting() {
    this._stopWaiting();
    this._status = 'waiting';
    const exe = state.targetExe;
    console.warn(`[session] ${exe} closed — staying in the channel and waiting for it to reopen.`);

    const waiter = { deadline: Date.now() + this._waitLimitMs, timer: null, busy: false };
    this._waiter = waiter;

    const tick = async () => {
      if (this._waiter !== waiter || waiter.busy) return;
      if (Date.now() > waiter.deadline) {
        const notify = this._notify;
        this._notify = null;
        await this._enqueue(async () => {
          if (this._waiter !== waiter) return;
          console.warn(`[session] ${exe} did not come back within ${Math.round(this._waitLimitMs / 60000)} min — leaving the channel.`);
          await this._teardownLocked();
        }).catch(() => {});
        if (notify) { try { notify(new Error(`${exe} closed and did not reopen`)); } catch (_) {} }
        return;
      }

      waiter.busy = true;
      try {
        const procs = (await this._findProcesses())
          .filter(p => p.name.toLowerCase() === String(exe).toLowerCase());
        const pick = chooseCandidate(procs);
        if (!pick) return;

        await this._enqueue(async () => {
          if (this._waiter !== waiter || !state.connection) return;
          try {
            await this._attachLocked(state.connection, pick.pid);
          } catch {
            this._status = 'waiting'; // e.g. no audio session yet — retry next tick
            return;
          }
          this._stopWaiting();
          state.targetPid = pick.pid;
          state.targetName = pick.title || state.targetName;
          console.log(`[session] ${exe} is back (process ${pick.pid}) — streaming again.`);
        });
      } catch (_) {
        // listing failed — try again next tick
      } finally {
        waiter.busy = false;
      }
    };

    waiter.timer = setInterval(tick, this._pollMs);
    waiter.timer.unref?.();
  }

  _stopWaiting() {
    if (this._waiter) clearInterval(this._waiter.timer);
    this._waiter = null;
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
    this._stopWaiting();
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

module.exports = { session, AudioSessionService, chooseCandidate, WAIT_POLL_MS, WAIT_LIMIT_MS };
