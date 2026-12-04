'use strict';

// Stream volume shared by the app window and /volume: applies the gain to
// the live mixer immediately and persists it (debounced) to config.

const { mixer, setGain } = require('./pipeline');
const { configExists, loadConfig, updateConfig } = require('../config/config');

let saveTimer = null;

/** Set volume in percent (0–200). Returns the clamped value. */
function setVolume(percent) {
  const p = setGain(percent);
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => { try { updateConfig({ volume: p }); } catch (_) {} }, 500);
  return p;
}

function getVolume() {
  return Math.round(mixer.gain * 100);
}

function initVolumeFromConfig() {
  let v = 100;
  try { if (configExists()) v = loadConfig().volume ?? 100; } catch (_) {}
  setGain(typeof v === 'number' ? v : 100);
}

module.exports = { setVolume, getVolume, initVolumeFromConfig };
