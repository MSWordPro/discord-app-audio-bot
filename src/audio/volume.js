'use strict';

// Stream volume, mute and loudness options, shared by the app window, the
// tray / hotkey and /volume. Applied to the live mixer immediately; volume
// and the loudness switches persist (debounced) to config. Mute does not
// persist: a restarted bot is never silently muted.

const { mixer, setGain, setDynamics, setOpusBitrate, getOpusBitrate, BITRATES } = require('./pipeline');
const { configExists, loadConfig, updateConfig } = require('../config/config');

let saveTimer = null;
let pending = {};
function save(patch) {
  Object.assign(pending, patch);
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    const p = pending; pending = {};
    try { updateConfig(p); } catch (_) {}
  }, 500);
}

/** Set volume in percent (0–200). Returns the clamped value. */
function setVolume(percent) {
  const p = setGain(percent);
  save({ volume: p });
  return p;
}

function getVolume() {
  return Math.round(mixer.gain * 100);
}

/** Mute on/off; omit `on` to toggle. Returns the new state. */
function setMuted(on) {
  mixer.muted = typeof on === 'boolean' ? on : !mixer.muted;
  console.log(mixer.muted ? '[audio] Stream muted.' : '[audio] Stream unmuted.');
  return mixer.muted;
}

function isMuted() { return mixer.muted; }

/** { limiter?, autoLevel? } → the current pair, persisted. */
function setAudioOptions(opts = {}) {
  const now = setDynamics(opts);
  save(now);
  return now;
}

function getAudioOptions() { return setDynamics({}); }

/** Stream bitrate in kbps (one of BITRATES); applies to a live stream at once. */
function setBitrate(kbps) {
  const k = setOpusBitrate(kbps);
  save({ bitrateKbps: k });
  console.log(`[audio] Stream bitrate set to ${k} kbps.`);
  return k;
}

function getBitrate() { return getOpusBitrate(); }

function initVolumeFromConfig() {
  let cfg = {};
  try { if (configExists()) cfg = loadConfig(); } catch (_) {}
  setGain(typeof cfg.volume === 'number' ? cfg.volume : 100);
  setDynamics({
    limiter: cfg.limiter !== false,      // on unless turned off
    autoLevel: cfg.autoLevel === true,   // off unless turned on
  });
  if (BITRATES.includes(cfg.bitrateKbps)) setOpusBitrate(cfg.bitrateKbps);
}

module.exports = { setVolume, getVolume, setMuted, isMuted, setAudioOptions, getAudioOptions, setBitrate, getBitrate, BITRATES, initVolumeFromConfig };
