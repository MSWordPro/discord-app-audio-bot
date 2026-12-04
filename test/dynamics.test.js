'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createDynamics, CEILING, TARGET_RMS } = require('../src/audio/dynamics');

const RATE = 48000;
const FULL = 32768;

// `ms` of a stereo sine at `amp` (0..1), as s16le frames.
function sine(ms, amp, hz = 440, phase0 = 0) {
  const n = Math.round(RATE * ms / 1000);
  const b = Buffer.alloc(n * 4);
  for (let i = 0; i < n; i++) {
    const s = Math.round(Math.sin(2 * Math.PI * hz * (i + phase0) / RATE) * amp * 32767);
    b.writeInt16LE(s, i * 4); b.writeInt16LE(s, i * 4 + 2);
  }
  return b;
}

function peak(b) {
  let p = 0;
  for (let i = 0; i < b.length; i += 2) p = Math.max(p, Math.abs(b.readInt16LE(i)));
  return p / FULL;
}

function rms(b) {
  let s = 0;
  for (let i = 0; i < b.length; i += 2) { const x = b.readInt16LE(i) / FULL; s += x * x; }
  return Math.sqrt(s / (b.length / 2));
}

// Feed `totalMs` of audio in 10 ms chunks, return the last chunk processed.
function run(d, totalMs, amp, volume = 1) {
  let last;
  for (let t = 0; t < totalMs; t += 10) {
    last = sine(10, amp, 440, t * 48);
    d.process(last, volume);
  }
  return last;
}

test('limiter keeps peaks at or below −1 dBFS when volume is boosted', () => {
  const d = createDynamics();
  for (let t = 0; t < 500; t += 10) {
    const c = sine(10, 0.9, 440, t * 48);
    d.process(c, 2); // 200 %: would hit 1.8× full scale
    assert.ok(peak(c) <= CEILING + 1 / FULL, `chunk at ${t} ms peaked at ${peak(c).toFixed(4)}`);
  }
  assert.ok(d.readStats().limitDb < -6, 'reports the gain reduction');
});

test('limiter leaves audio below the ceiling untouched', () => {
  const d = createDynamics();
  const src = sine(50, 0.5);
  const c = Buffer.from(src);
  d.process(c, 1);
  assert.ok(c.equals(src), 'bit-identical at unity gain below the ceiling');
  assert.equal(d.readStats().limitDb, 0);
});

test('limiter recovers after a loud burst', () => {
  const d = createDynamics();
  run(d, 200, 1, 2);                 // hard limiting
  const after = run(d, 2000, 0.3);   // 2 s of quiet audio
  assert.ok(Math.abs(peak(after) - 0.3) < 0.01, `quiet audio back to full level, got ${peak(after)}`);
});

test('with the limiter off, volume above 100 % hard-clips', () => {
  const d = createDynamics();
  d.state.limiter = false;
  const c = sine(10, 0.9);
  d.process(c, 2);
  assert.ok(peak(c) > 0.999);
});

test('leveler lifts a quiet source and tames a loud one toward the target', () => {
  const target = TARGET_RMS;
  for (const amp of [0.03, 0.9]) {
    const d = createDynamics();
    d.state.autoLevel = true;
    const before = rms(sine(10, amp));
    const out = run(d, 12000, amp);
    const errBefore = Math.abs(20 * Math.log10(before / target));
    const errAfter = Math.abs(20 * Math.log10(rms(out) / target));
    assert.ok(errAfter < errBefore / 2, `amp ${amp}: ${errBefore.toFixed(1)} dB off → ${errAfter.toFixed(1)} dB off`);
  }
});

test('leveler gain is bounded to ±12 dB and moves gradually', () => {
  const d = createDynamics();
  d.state.autoLevel = true;
  run(d, 1000, 0.005 * 4); // very quiet but above the gate
  const s1 = d.readStats().levelDb;
  assert.ok(s1 > 0 && s1 <= 4.1, `rises at most ~4 dB per second, got ${s1}`);
  run(d, 10000, 0.02);
  assert.ok(d.readStats().levelDb <= 12);
});

test('leveler holds its gain through silence instead of boosting noise', () => {
  const d = createDynamics();
  d.state.autoLevel = true;
  run(d, 5000, 0.3);
  const held = d.state.levelDb;
  run(d, 5000, 0.0005); // −66 dBFS: below the gate
  assert.ok(Math.abs(d.state.levelDb - held) < 0.5, `gain stayed at ${held.toFixed(1)} dB, now ${d.state.levelDb.toFixed(1)}`);
});
