'use strict';

const { Readable, Transform } = require('stream');
const {
  createAudioResource,
  StreamType,
  createAudioPlayer,
  VoiceConnectionStatus,
  entersState,
} = require('@discordjs/voice');
const { createDynamics } = require('./dynamics');

// 48 kHz stereo s16le = 192 bytes per millisecond, 4 bytes per sample frame
const BYTES_PER_MS = 48 * 2 * 2;
const FRAME_BYTES  = 4;

// Pre-buffers this many ms of PCM before allowing data through —
// absorbs WASAPI scheduling jitter. Paid once as standing latency.
const PREBUFFER_MS    = 60;
const PREBUFFER_BYTES = BYTES_PER_MS * PREBUFFER_MS;

// Hard cap on buffered audio. If the consumer stalls (voice reconnect,
// event-loop hiccup) we drop the OLDEST audio instead of queueing it, so a
// stall can never permanently ratchet up latency. A live stream drops, never queues.
const MAX_BUFFER_MS    = 400;
const MAX_BUFFER_BYTES = BYTES_PER_MS * MAX_BUFFER_MS;

// Opus bitrate. libopus' automatic default for 48 kHz stereo / 20 ms frames
// is ~99 kbps. prism-media's setBitrate clamps to 128 kbps, so the encoder is
// tuned directly through applyEncoderCTL: any of BITRATES (Opus tops out at
// 510), plus the "music" signal hint. Changeable live.
const OPUS_BITRATE = 128_000;            // default
const BITRATES = [128, 192, 256, 320, 384, 510];   // kbps offered in Settings
const CTL_SET_BITRATE = 4002;
const CTL_SET_SIGNAL = 4024;
const OPUS_SIGNAL_MUSIC = 3002;

const opus = {
  bitrate: OPUS_BITRATE,
  live: null,                            // the current stream's prism encoder
  sent: [],                              // [ms, bytes] per encoded packet, last ~2 s
};

// Point a prism opus.Encoder at the chosen bitrate and the music hint.
function tuneEncoder(enc) {
  const native = enc?.encoder;
  if (typeof native?.applyEncoderCTL !== 'function') return false;
  native.applyEncoderCTL(CTL_SET_BITRATE, opus.bitrate);
  native.applyEncoderCTL(CTL_SET_SIGNAL, OPUS_SIGNAL_MUSIC);
  return true;
}

/** Set the stream bitrate in kbps (one of BITRATES). Applies live. */
function setOpusBitrate(kbps) {
  const k = Number(kbps);
  if (!BITRATES.includes(k)) throw new Error(`Bitrate must be one of ${BITRATES.join(', ')} kbps.`);
  opus.bitrate = k * 1000;
  if (opus.live) tuneEncoder(opus.live);
  opus.sent = [];                        // the meter shows the new setting, not a blend
  return k;
}

function getOpusBitrate() { return opus.bitrate / 1000; }

// Count what the encoder actually produces (wraps push: adding a 'data'
// listener would switch the stream to flowing mode and steal the packets).
function meterEncoder(enc) {
  const push = enc.push;
  enc.push = function (chunk, ...rest) {
    if (chunk) {
      const now = Date.now();
      opus.sent.push([now, chunk.length]);
      while (opus.sent.length && now - opus.sent[0][0] > 2000) opus.sent.shift();
    }
    return push.call(this, chunk, ...rest);
  };
}

/** Measured encoder output over the last ~2 s in kbps, or null when idle. */
function readSentKbps() {
  const s = opus.sent;
  if (s.length < 10 || Date.now() - s[s.length - 1][0] > 500) return null;
  // Each packet is exactly 20 ms of audio: divide by audio time, not wall
  // time, so bursts (catching up after a stall) don't inflate the figure.
  const bytes = s.reduce((a, [, b]) => a + b, 0);
  return Math.round((bytes * 8) / (s.length * 20)); // bits per ms = kbps
}

// Live source adapter: consumes the capture pipe in flowing mode (so the C#
// helper is never blocked on a full pipe) and exposes a Readable for the
// Opus encoder. Holds at most MAX_BUFFER_BYTES; drops oldest when exceeded.
// All queued chunks are kept aligned to whole 4-byte sample frames so a drop
// can never shear a frame (which would corrupt every sample after it).
function createLiveBuffer(pcmStream) {
  const queue = [];
  let carry        = null;   // partial frame awaiting completion
  let flowing      = false;  // becomes true once the pre-buffer has filled
  let pulling      = false;  // downstream wants data
  let ended        = false;
  let lastDropLog  = 0;
  let windowDropped = 0;     // dropped within the current log window

  // Live stats surfaced to /status. queuedBytes mirrors current buffer depth.
  const stats = { queuedBytes: 0, droppedBytesTotal: 0 };

  const out = new Readable({
    highWaterMark: PREBUFFER_BYTES,
    read() {
      pulling = true;
      drain();
    },
  });

  function drain() {
    while (pulling && queue.length > 0) {
      const chunk = queue.shift();
      stats.queuedBytes -= chunk.length;
      // Muted: discard instead of sending silence, exactly like a paused
      // source — the player idles and Discord's speaking ring goes dark.
      if (mixer.muted) continue;
      applyGainMeter(chunk);
      pulling = out.push(chunk);
    }
    if (ended && queue.length === 0) out.push(null);
  }

  function dropOldest() {
    let toDrop = stats.queuedBytes - MAX_BUFFER_BYTES;
    if (toDrop <= 0) return;
    // Round to whole frames so alignment is preserved.
    toDrop -= toDrop % FRAME_BYTES;

    let dropped = 0;
    while (dropped < toDrop && queue.length > 0) {
      const head = queue[0];
      const remaining = toDrop - dropped;
      if (head.length <= remaining) {
        queue.shift();
        dropped += head.length;
      } else {
        const cut = remaining - (remaining % FRAME_BYTES);
        if (cut === 0) break;
        queue[0] = head.subarray(cut);
        dropped += cut;
      }
    }
    stats.queuedBytes       -= dropped;
    stats.droppedBytesTotal += dropped;
    windowDropped           += dropped;

    const now = Date.now();
    if (now - lastDropLog > 5000) {
      console.warn(`[pipeline] dropped ${Math.round(windowDropped / BYTES_PER_MS)} ms of stale audio to stay live`);
      windowDropped = 0;
      lastDropLog   = now;
    }
  }

  pcmStream.on('data', chunk => {
    // Re-align to whole sample frames before queueing.
    if (carry) {
      chunk = Buffer.concat([carry, chunk]);
      carry = null;
    }
    const rem = chunk.length % FRAME_BYTES;
    if (rem !== 0) {
      carry = chunk.subarray(chunk.length - rem);
      chunk = chunk.subarray(0, chunk.length - rem);
    }
    if (chunk.length === 0) return;

    queue.push(chunk);
    stats.queuedBytes += chunk.length;
    if (stats.queuedBytes > MAX_BUFFER_BYTES) dropOldest();

    if (!flowing && stats.queuedBytes >= PREBUFFER_BYTES) flowing = true;
    if (flowing) drain();
  });

  pcmStream.on('end',   () => { ended = true; drain(); });
  pcmStream.on('close', () => { ended = true; drain(); });
  pcmStream.on('error', err => out.destroy(err));

  return { stream: out, stats };
}

// ── Volume, dynamics + level meter ───────────────────────────────────────────
// One shared mixer state: the UI sets `gain` (volume) and the dynamics
// switches; the stage below applies leveler → volume → limiter (dynamics.js)
// and records the post-processing peak of each channel. readLevels() returns
// the peaks since the last read (0..1) and resets them, so a 15 Hz poller sees
// a proper peak-hold per frame rather than a single sample.
const dynamics = createDynamics();
const mixer = { gain: 1, muted: false, peakL: 0, peakR: 0, lastAudioAt: 0, dynamics };

function setGain(percent) {
  const p = Math.max(0, Math.min(200, Number(percent) || 0));
  mixer.gain = p / 100;
  return p;
}

/** { limiter, autoLevel } — either may be omitted. Returns the current pair. */
function setDynamics({ limiter, autoLevel } = {}) {
  if (typeof limiter === 'boolean') dynamics.state.limiter = limiter;
  if (typeof autoLevel === 'boolean') dynamics.state.autoLevel = autoLevel;
  return { limiter: dynamics.state.limiter, autoLevel: dynamics.state.autoLevel };
}

function readLevels() {
  const { limitDb, levelDb } = dynamics.readStats();
  const levels = { l: mixer.peakL / 32768, r: mixer.peakR / 32768, limitDb, levelDb };
  mixer.peakL = 0;
  mixer.peakR = 0;
  return levels;
}

// Process in place and record peaks. `chunk` is always whole frames (the live
// buffer guarantees it) and is exclusively ours, so mutating is safe.
// Done inside the live buffer's drain, NOT as a separate Transform — an extra
// stream stage would add its own buffering outside the drop-oldest cap.
function applyGainMeter(chunk) {
  const { peakL, peakR } = dynamics.process(chunk, mixer.gain);
  if (peakL > mixer.peakL) mixer.peakL = peakL;
  if (peakR > mixer.peakR) mixer.peakR = peakR;
  if (peakL > 64 || peakR > 64) mixer.lastAudioAt = Date.now();
}

// Diagnostic tap (opt-in via DEBUG_AUDIO=1): logs KB/3s and peak amplitude.
function createDiagTap() {
  let windowBytes = 0;
  let windowPeak  = 0;

  const tap = new Transform({
    transform(chunk, _enc, cb) {
      windowBytes += chunk.length;
      for (let i = 0; i + 1 < chunk.length; i += 2) {
        const s = Math.abs(chunk.readInt16LE(i));
        if (s > windowPeak) windowPeak = s;
      }
      cb(null, chunk);
    },
  });

  const interval = setInterval(() => {
    const kb    = (windowBytes / 1024).toFixed(1);
    const level = windowPeak > 200
      ? '█'.repeat(Math.min(10, Math.round(windowPeak / 3277)))
      : '(silent)';
    console.log(`[pipeline] pcm: ${kb} KB/3s  peak ${windowPeak}/32767  ${level}`);
    windowBytes = 0;
    windowPeak  = 0;
  }, 3000);

  tap.once('close', () => clearInterval(interval));
  return tap;
}

// Creates a Discord AudioResource from a raw PCM Readable stream.
// Pipeline: pcmStream → live buffer (60 ms pre-fill, 400 ms drop-oldest cap,
//           gain + meter applied on drain) → Opus encoder
// The stream must be s16le, 48 kHz, 2-channel (what AudioCapture.exe produces).
function createPcmResource(pcmStream) {
  const { stream, stats } = createLiveBuffer(pcmStream);
  let source = stream;
  if (process.env.DEBUG_AUDIO) source = source.pipe(createDiagTap());

  const resource = createAudioResource(source, {
    inputType: StreamType.Raw,
    inlineVolume: false,
    silencePaddingFrames: 10,
  });
  const enc = resource.encoder;
  if (enc) {
    try {
      if (!tuneEncoder(enc)) enc.setBitrate(opus.bitrate); // non-native fallback (≤128)
    } catch (_) { /* keep encoder default */ }
    meterEncoder(enc);
    opus.live = enc;
    opus.sent = [];
    enc.once('close', () => { if (opus.live === enc) opus.live = null; });
  }
  return { resource, stats };
}

// Waits for a VoiceConnection to become Ready, throws after timeout.
async function waitForReady(connection, timeoutMs = 30_000) {
  // Log every state transition so we can see exactly where it stalls.
  connection.on('stateChange', (oldState, newState) => {
    console.log(`[voice] ${oldState.status} → ${newState.status}`);
  });

  try {
    await entersState(connection, VoiceConnectionStatus.Ready, timeoutMs);
  } catch {
    const stuck = connection.state.status;
    connection.destroy();

    const hints = {
      signalling:   'Stuck at signalling — Discord WebSocket handshake did not complete. ' +
                    'Check that the bot token is valid and the bot is in the server.',
      connecting:   'Stuck at connecting — UDP hole-punch failed. ' +
                    'Check Windows Firewall: allow outbound UDP on ports 50000-65535, ' +
                    'or run: New-NetFirewallRule -DisplayName "Discord Voice" ' +
                    '-Direction Outbound -Protocol UDP -Action Allow',
      disconnected: 'Connection was disconnected. The bot may have been kicked or lost network.',
    };

    throw new Error(
      `Voice connection timed out (stuck at: ${stuck}). ` +
      (hints[stuck] ?? 'Check bot voice permissions (Connect + Speak) in that channel.'));
  }
}

// Wires a capture stream into a voice connection.
// Returns { player, subscription } so the session owner can manage both.
function attachCaptureToConnection(connection, pcmStream) {
  // WASAPI loopback only delivers packets while the source app renders audio —
  // pausing Spotify starves the encoder. With the default maxMissedFrames (5)
  // the player would permanently stop after ~100 ms of that, so effectively
  // disable the limit and let the player wait out underruns instead.
  const player = createAudioPlayer({
    behaviors: { maxMissedFrames: Number.MAX_SAFE_INTEGER },
  });
  const { resource, stats } = createPcmResource(pcmStream);

  player.play(resource);
  const subscription = connection.subscribe(player);

  player.on('error', err => {
    console.error('[pipeline] player error:', err.message);
  });

  return { player, subscription, stats };
}

module.exports = { BYTES_PER_MS, OPUS_BITRATE, BITRATES, setOpusBitrate, getOpusBitrate, readSentKbps, tuneEncoder, createLiveBuffer, mixer, setGain, setDynamics, readLevels, createPcmResource, waitForReady, attachCaptureToConnection };
