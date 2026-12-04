'use strict';

// Loudness control applied to the live PCM (s16le, 48 kHz, stereo) in place:
//
//   source → leveler (optional) → volume → limiter (default on) → Opus
//
// Leveler: a slow automatic gain that nudges the stream toward a steady
//   average level (TARGET_RMS), so a quiet YouTube video and a loud game end
//   up roughly as loud. It measures smoothed RMS over ~1.5 s, ignores silence
//   (so pauses never get boosted into hiss), moves at most +4 dB/s up and
//   −12 dB/s down, and stays within ±12 dB.
//
// Limiter: a zero-latency stereo-linked peak limiter with its ceiling at
//   −1 dBFS. When a sample would go over, the gain drops at once to exactly
//   meet the ceiling, then recovers smoothly (~200 ms), so loud passages and
//   volume above 100 % are turned down instead of clipped. No look-ahead, so
//   it adds no delay to the stream.

const RATE = 48000;
const FRAME_BYTES = 4;
const FULL = 32768;

const CEILING = Math.pow(10, -1 / 20);                // −1 dBFS
const RELEASE = 1 - Math.exp(-1 / (0.2 * RATE));      // ~200 ms time constant

const TARGET_RMS = Math.pow(10, -18 / 20);            // −18 dBFS average
const GATE_RMS = Math.pow(10, -45 / 20);              // below this = silence, hold
const LEVEL_TAU_S = 1.5;
const LEVEL_MIN_DB = -12, LEVEL_MAX_DB = 12;
const LEVEL_UP_DB_S = 4, LEVEL_DOWN_DB_S = 12;

const db = x => 20 * Math.log10(x);
const undb = d => Math.pow(10, d / 20);

function createDynamics() {
  const state = {
    limiter: true,
    autoLevel: false,
    limGain: 1,         // current limiter gain (≤ 1)
    minLimGain: 1,      // deepest limiting since last readStats()
    levelDb: 0,         // current leveler gain in dB
    levelMs: null,      // smoothed mean square of the source (0..1 scale)
  };

  // Leveler: decide this chunk's gain from the source's smoothed loudness.
  function nextLevelDb(chunk, frames) {
    let sum = 0;
    for (let i = 0; i + 3 < chunk.length; i += FRAME_BYTES) {
      const l = chunk.readInt16LE(i) / FULL, r = chunk.readInt16LE(i + 2) / FULL;
      sum += (l * l + r * r) / 2;
    }
    const ms = sum / frames;
    const dt = frames / RATE;
    if (Math.sqrt(ms) >= GATE_RMS) {
      const k = 1 - Math.exp(-dt / LEVEL_TAU_S);
      state.levelMs = state.levelMs === null ? ms : state.levelMs + (ms - state.levelMs) * k;
    }
    if (state.levelMs === null) return state.levelDb;
    const want = Math.max(LEVEL_MIN_DB, Math.min(LEVEL_MAX_DB, db(TARGET_RMS) - db(Math.sqrt(state.levelMs))));
    const step = want > state.levelDb ? Math.min(want - state.levelDb, LEVEL_UP_DB_S * dt)
                                      : Math.max(want - state.levelDb, -LEVEL_DOWN_DB_S * dt);
    return state.levelDb + step;
  }

  /**
   * Processes whole s16le stereo frames in place.
   * @param {Buffer} chunk
   * @param {number} volume linear user gain (1 = 100 %)
   * @returns {{peakL: number, peakR: number}} post-processing peaks (0..32768)
   */
  function process(chunk, volume) {
    const frames = Math.floor(chunk.length / FRAME_BYTES);
    if (frames === 0) return { peakL: 0, peakR: 0 };

    // Leveler gain ramps linearly across the chunk (no zipper noise).
    let g0 = 1, g1 = 1;
    if (state.autoLevel) {
      const from = state.levelDb;
      state.levelDb = nextLevelDb(chunk, frames);
      g0 = undb(from); g1 = undb(state.levelDb);
    } else {
      state.levelDb = 0;
    }

    const limit = state.limiter;
    let lim = state.limGain, minLim = state.minLimGain;
    let pl = 0, pr = 0;
    const gStep = (g1 - g0) / frames;

    for (let f = 0, i = 0; f < frames; f++, i += FRAME_BYTES) {
      const pre = (g0 + gStep * f) * volume / FULL;
      let l = chunk.readInt16LE(i) * pre;
      let r = chunk.readInt16LE(i + 2) * pre;

      if (limit) {
        const a = Math.max(l < 0 ? -l : l, r < 0 ? -r : r);
        if (a * lim > CEILING) lim = CEILING / a;
        else lim += (1 - lim) * RELEASE;
        if (lim < minLim) minLim = lim;
        l *= lim; r *= lim;
      }

      let sl = Math.round(l * FULL), sr = Math.round(r * FULL);
      if (sl > 32767) sl = 32767; else if (sl < -32768) sl = -32768;
      if (sr > 32767) sr = 32767; else if (sr < -32768) sr = -32768;
      chunk.writeInt16LE(sl, i);
      chunk.writeInt16LE(sr, i + 2);
      const al = sl < 0 ? -sl : sl, ar = sr < 0 ? -sr : sr;
      if (al > pl) pl = al;
      if (ar > pr) pr = ar;
    }

    state.limGain = limit ? lim : 1;
    state.minLimGain = minLim;
    return { peakL: pl, peakR: pr };
  }

  /** Gain reduction since the last call (dB ≤ 0) and the leveler's gain (dB). */
  function readStats() {
    const out = { limitDb: state.minLimGain < 1 ? db(state.minLimGain) : 0, levelDb: state.levelDb };
    state.minLimGain = state.limGain;
    return out;
  }

  function reset() {
    state.limGain = 1; state.minLimGain = 1; state.levelDb = 0; state.levelMs = null;
  }

  return { state, process, readStats, reset };
}

module.exports = { createDynamics, CEILING, TARGET_RMS };
