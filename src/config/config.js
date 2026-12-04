'use strict';

const { execFileSync } = require('child_process');
const fs   = require('fs');
const os   = require('os');
const path = require('path');

const HELPER = path.join(__dirname, '../../native/bin/AudioCapture.exe');
// DAAB_CONFIG_DIR overrides the location (used for testing a clean setup).
const CONFIG_DIR  = process.env.DAAB_CONFIG_DIR ||
  path.join(os.homedir(), 'AppData', 'Roaming', 'DiscordAppAudioBot');
const CONFIG_FILE = path.join(CONFIG_DIR, 'config.json');

// ─── Schema ──────────────────────────────────────────────────────────────────
//
// {
//   tokenEncrypted: string,   // DPAPI-encrypted bot token (base64)
//   guildId: string,
//   defaultVoiceChannelId: string,
//   applicationId: string,
//   targetProcessName: string,  // e.g. "chrome"
//   volume: number,             // stream gain in percent, 0–200 (default 100)
//   ownerIds: string[]          // optional command allowlist
// }

function ensureConfigDir() {
  if (!fs.existsSync(CONFIG_DIR))
    fs.mkdirSync(CONFIG_DIR, { recursive: true });
}

// ─── DPAPI helpers ────────────────────────────────────────────────────────────
// The secret travels over stdin, never argv — command lines are readable by
// any same-user process and end up in EDR/ETW logs.

function encryptToken(plaintext) {
  const out = execFileSync(HELPER, ['dpapi', 'encrypt'], {
    input: plaintext,
    encoding: 'utf8',
    windowsHide: true,
  });
  return out.trim();
}

function decryptToken(base64) {
  const out = execFileSync(HELPER, ['dpapi', 'decrypt'], {
    input: base64,
    encoding: 'utf8',
    windowsHide: true,
  });
  return out.trim();
}

// ─── Public API ───────────────────────────────────────────────────────────────

function configExists() {
  return fs.existsSync(CONFIG_FILE);
}

function loadConfig() {
  if (!configExists())
    throw new Error(`Config not found at ${CONFIG_FILE}. Run: npm run setup`);
  return JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
}

function saveConfig(cfg) {
  ensureConfigDir();
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(cfg, null, 2), 'utf8');
}

// Shallow-merge `patch` into the saved config (creating it if needed).
function updateConfig(patch) {
  const cfg = configExists() ? loadConfig() : {};
  Object.assign(cfg, patch);
  saveConfig(cfg);
  return cfg;
}

// True when a token is stored and decrypts for this Windows account.
function hasUsableToken() {
  try { return getToken().length > 0; } catch { return false; }
}

// Returns the bot token in plaintext (decrypts on each call — cheap via DPAPI).
function getToken() {
  const cfg = loadConfig();
  if (!cfg.tokenEncrypted)
    throw new Error('No token stored. Run: npm run setup');
  return decryptToken(cfg.tokenEncrypted);
}

function saveToken(plaintext) {
  ensureConfigDir();
  let cfg = {};
  if (configExists()) cfg = loadConfig();
  cfg.tokenEncrypted = encryptToken(plaintext);
  saveConfig(cfg);
}

module.exports = {
  configExists,
  loadConfig,
  saveConfig,
  updateConfig,
  getToken,
  hasUsableToken,
  saveToken,
  CONFIG_FILE,
  CONFIG_DIR,
};
