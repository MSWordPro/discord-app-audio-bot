'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { PassThrough } = require('stream');
const { createLiveBuffer, setGain, setDynamics, readLevels, mixer, BYTES_PER_MS } = require('../src/audio/pipeline');

const FRAME = 4;

// Build N stereo frames with constant left/right sample values.
function frames(n, l, r) {
  const b = Buffer.alloc(n * FRAME);
  for (let i = 0; i < n; i++) { b.writeInt16LE(l, i * FRAME); b.writeInt16LE(r, i * FRAME + 2); }
  return b;
}

// Read everything currently available from a Readable.
function drain(readable) {
  const chunks = [];
  let c;
  while ((c = readable.read()) !== null) chunks.push(c);
  return Buffer.concat(chunks);
}

test.beforeEach(() => { setGain(100); setDynamics({ limiter: true, autoLevel: false }); mixer.dynamics.reset(); readLevels(); });

test('holds audio until the 60 ms pre-buffer has filled', () => {
  const src = new PassThrough();
  const { stream } = createLiveBuffer(src);
  stream.read(0); // ask for data

  src.write(frames(48 * 30, 1000, 1000)); // 30 ms
  assert.equal(drain(stream).length, 0, 'nothing should flow before 60 ms');

  src.write(frames(48 * 40, 1000, 1000)); // now 70 ms total
  assert.equal(drain(stream).length, BYTES_PER_MS * 70);
});

test('re-aligns chunks that split a sample frame', () => {
  const src = new PassThrough();
  const { stream } = createLiveBuffer(src);
  stream.read(0);

  const all = frames(48 * 80, 1234, -4321);
  // Feed in awkward 7-byte-misaligned pieces.
  for (let i = 0; i < all.length; i += 1001) src.write(all.subarray(i, i + 1001));

  const out = drain(stream);
  assert.equal(out.length % FRAME, 0, 'output is whole frames');
  for (let i = 0; i < out.length; i += FRAME) {
    assert.equal(out.readInt16LE(i), 1234);
    assert.equal(out.readInt16LE(i + 2), -4321);
  }
});

test('caps buffered audio at 400 ms by dropping the oldest', () => {
  const src = new PassThrough();
  const { stream, stats } = createLiveBuffer(src);
  // Nobody reads: the consumer is stalled. Push 1 s, the oldest marked by value.
  src.write(frames(48 * 500, 1, 1));  // old 500 ms
  src.write(frames(48 * 500, 2, 2));  // newest 500 ms

  assert.ok(stats.queuedBytes <= BYTES_PER_MS * 400, `queued ${stats.queuedBytes / BYTES_PER_MS} ms`);
  assert.ok(stats.droppedBytesTotal >= BYTES_PER_MS * 600);

  const out = drain(stream);
  // Everything that survived is the newest audio.
  for (let i = 0; i < out.length; i += FRAME) assert.equal(out.readInt16LE(i), 2);
});

test('applies gain and clamps instead of wrapping (limiter off)', () => {
  setDynamics({ limiter: false });
  const src = new PassThrough();
  const { stream } = createLiveBuffer(src);
  stream.read(0);

  setGain(50);
  src.write(frames(48 * 70, 20000, -10000));
  let out = drain(stream);
  assert.equal(out.readInt16LE(0), 10000);
  assert.equal(out.readInt16LE(2), -5000);

  setGain(200);
  src.write(frames(48 * 10, 30000, -30000));
  out = drain(stream);
  assert.equal(out.readInt16LE(0), 32767, 'positive clamp');
  assert.equal(out.readInt16LE(2), -32768, 'negative clamp');
});

test('level meter reports per-channel peaks and resets on read', () => {
  const src = new PassThrough();
  const { stream } = createLiveBuffer(src);
  stream.read(0);
  readLevels();

  src.write(frames(48 * 70, 16384, -8192));
  drain(stream);
  const lv = readLevels();
  assert.equal(lv.l, 0.5);
  assert.equal(lv.r, 0.25);
  assert.deepEqual(readLevels(), { l: 0, r: 0, limitDb: 0, levelDb: 0 }, 'reset after read');
});

test('volume is clamped to 0–200 %', () => {
  assert.equal(setGain(-5), 0);
  assert.equal(setGain(500), 200);
  assert.equal(setGain('nonsense'), 0);
  setGain(100);
});
