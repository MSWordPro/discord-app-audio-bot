'use strict';

// The real native Opus encoder, through the real createPcmResource path:
// proves the bitrate setting gets past prism-media's 128 kbps clamp, that
// changing it applies to a running stream, and that the "kbps sent" meter
// reports what the encoder actually produced.

const test = require('node:test');
const assert = require('node:assert/strict');
const { PassThrough } = require('node:stream');
const pipeline = require('../src/audio/pipeline');

const FRAME = 960 * 4;               // 20 ms of s16le stereo at 48 kHz

// Dense, music-like test signal: noise plus a few tones in both channels,
// so a VBR encoder has reason to use whatever bitrate it is allowed.
function pcm(frames, seed = 1) {
  const buf = Buffer.alloc(frames * FRAME);
  let s = seed;
  for (let i = 0; i < frames * 960; i++) {
    s = (s * 1103515245 + 12345) & 0x7fffffff;
    const noise = (s / 0x7fffffff - 0.5) * 0.5;
    const t = i / 48000;
    const tone = 0.15 * Math.sin(2 * Math.PI * 220 * t) + 0.1 * Math.sin(2 * Math.PI * 3520 * t);
    buf.writeInt16LE(Math.round((noise + tone) * 12000), i * 4);
    s = (s * 1103515245 + 12345) & 0x7fffffff;
    buf.writeInt16LE(Math.round(((s / 0x7fffffff - 0.5) * 0.5 + tone) * 12000), i * 4 + 2);
  }
  return buf;
}

// Pull `n` Opus packets out of the resource, like the audio player does.
async function packets(resource, n) {
  const out = [];
  const stream = resource.playStream;
  const deadline = Date.now() + 15_000;
  while (out.length < n) {
    if (Date.now() > deadline) throw new Error(`only ${out.length}/${n} packets within 15 s`);
    const p = stream.read();
    if (p) { out.push(p); continue; }
    await new Promise(r => setTimeout(r, 5));
  }
  return out;
}

const kbps = list => Math.round(list.reduce((a, p) => a + p.length, 0) * 8 / (list.length * 20));

test('encoder honours the chosen bitrate above 128 kbps, live, and the meter reports it', async t => {
  pipeline.setGain(100);
  pipeline.setDynamics({ limiter: false, autoLevel: false });
  pipeline.setOpusBitrate(128);

  const src = new PassThrough();
  const { resource } = pipeline.createPcmResource(src);
  // Feed like a live capture: 10 frames every 10 ms (faster than real time,
  // under the live buffer's 400 ms cap, which drops anything older).
  const signal = pcm(500);
  let pos = 0;
  const feeder = setInterval(() => {
    src.write(signal.subarray(pos * FRAME, (pos + 10) * FRAME));
    pos = (pos + 10) % 500;
  }, 10);
  t.after(() => { clearInterval(feeder); src.destroy(); resource.playStream.destroy(); pipeline.setOpusBitrate(128); });

  await packets(resource, 25);        // let the encoder settle
  const at128 = kbps(await packets(resource, 100));

  pipeline.setOpusBitrate(384);       // change while "live"
  await packets(resource, 10);
  const at384 = kbps(await packets(resource, 100));
  const metered = pipeline.readSentKbps();

  t.diagnostic(`measured: 128 setting → ${at128} kbps, 384 setting → ${at384} kbps, meter ${metered} kbps`);
  assert.ok(at128 > 100 && at128 < 150, `≈128 kbps at the default (got ${at128})`);
  assert.ok(at384 > 300, `well past prism-media's 128 kbps clamp (got ${at384})`);
  assert.ok(metered != null && Math.abs(metered - at384) / at384 < 0.25, `meter (${metered}) ≈ actual (${at384})`);
});

test('setOpusBitrate only accepts the offered values', () => {
  assert.deepEqual(pipeline.BITRATES, [128, 192, 256, 320, 384, 510]);
  assert.throws(() => pipeline.setOpusBitrate(999), /must be one of/);
  assert.throws(() => pipeline.setOpusBitrate('abc'), /must be one of/);
  assert.equal(pipeline.setOpusBitrate('256'), 256);
  assert.equal(pipeline.getOpusBitrate(), 256);
  pipeline.setOpusBitrate(128);
});
