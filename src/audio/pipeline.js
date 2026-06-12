'use strict';

const { Transform } = require('stream');
const {
  createAudioResource,
  StreamType,
  createAudioPlayer,
  AudioPlayerStatus,
  VoiceConnectionStatus,
  entersState,
} = require('@discordjs/voice');

// 48 kHz stereo s16le = 192 bytes per millisecond
const BYTES_PER_MS = 48 * 2 * 2;

// Pre-buffers this many ms of PCM before allowing data through.
// Absorbs WASAPI scheduling jitter without audible latency for a music bot.
const JITTER_BUFFER_MS  = 200;
const JITTER_BUFFER_BYTES = BYTES_PER_MS * JITTER_BUFFER_MS; // 38 400 bytes

// Holds PCM until JITTER_BUFFER_BYTES are accumulated, then switches to passthrough.
// Resets automatically if the stream restarts (hot-swap creates a new instance each time).
function createJitterBuffer() {
  const chunks = [];
  let bufferedBytes = 0;
  let flowing = false;

  return new Transform({
    highWaterMark: JITTER_BUFFER_BYTES * 4,
    transform(chunk, _enc, cb) {
      if (flowing) {
        cb(null, chunk);
        return;
      }
      chunks.push(chunk);
      bufferedBytes += chunk.length;
      if (bufferedBytes >= JITTER_BUFFER_BYTES) {
        flowing = true;
        this.push(Buffer.concat(chunks));
        chunks.length = 0;
      }
      cb();
    },
    flush(cb) {
      if (chunks.length > 0) this.push(Buffer.concat(chunks));
      cb();
    },
  });
}

// Diagnostic tap: logs KB/3s and peak amplitude so we can verify audio is flowing.
function createDiagTap() {
  let windowBytes = 0;
  let windowPeak  = 0;

  const tap = new Transform({
    highWaterMark: JITTER_BUFFER_BYTES * 2,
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
// Pipeline: pcmStream → jitter buffer (200 ms pre-fill) → diag tap → Opus encoder
// The stream must be s16le, 48 kHz, 2-channel (what AudioCapture.exe produces).
function createPcmResource(pcmStream) {
  const jitter = createJitterBuffer();
  const tap    = createDiagTap();
  pcmStream.pipe(jitter).pipe(tap);

  return createAudioResource(tap, {
    inputType: StreamType.Raw,
    inlineVolume: false,
    silencePaddingFrames: 10,
  });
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
// Returns a player so callers can monitor status.
function attachCaptureToConnection(connection, pcmStream) {
  const player   = createAudioPlayer();
  const resource = createPcmResource(pcmStream);

  player.play(resource);
  connection.subscribe(player);

  player.on('error', err => {
    console.error('[pipeline] player error:', err.message);
  });

  return player;
}

module.exports = { createPcmResource, waitForReady, attachCaptureToConnection };
