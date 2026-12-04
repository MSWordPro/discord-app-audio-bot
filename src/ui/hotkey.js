'use strict';

// Global mute hotkey: "Ctrl+Alt+M"-style text <-> RegisterHotKey arguments.
// At least one of Ctrl / Alt / Win is required so a bare key (or Shift+key)
// can never be swallowed system-wide.

const MODS = { ctrl: 0x2, alt: 0x1, shift: 0x4, win: 0x8 };
const ORDER = ['Ctrl', 'Alt', 'Shift', 'Win'];

const DEFAULT_HOTKEY = 'Ctrl+Alt+M';

function keyCode(key) {
  const k = key.toUpperCase();
  if (/^[A-Z0-9]$/.test(k)) return k.charCodeAt(0);              // VK_A..Z, VK_0..9 = ASCII
  const f = /^F([1-9]|1[0-9]|2[0-4])$/.exec(k);
  if (f) return 0x6f + Number(f[1]);                               // VK_F1 = 0x70
  const named = { PAUSE: 0x13, SCROLLLOCK: 0x91, INSERT: 0x2d, HOME: 0x24, END: 0x23,
                  PAGEUP: 0x21, PAGEDOWN: 0x22, NUMPAD0: 0x60 };
  return named[k.replace(/\s+/g, '')] ?? null;
}

/**
 * Parses "Ctrl+Alt+M" (case and spacing don't matter). Returns
 * { text, mods, vk } with `text` normalised, or null for "" / "off".
 * Throws a readable error for anything it can't register.
 */
function parseHotkey(input) {
  const raw = String(input ?? '').trim();
  if (!raw || raw.toLowerCase() === 'off') return null;
  const parts = raw.split('+').map(s => s.trim()).filter(Boolean);
  if (parts.length < 2) throw new Error('A hotkey needs a modifier, for example Ctrl+Alt+M.');
  const key = parts.pop();
  let mods = 0;
  for (const p of parts) {
    const m = MODS[p.toLowerCase() === 'control' ? 'ctrl' : p.toLowerCase()];
    if (!m) throw new Error(`"${p}" is not a modifier. Use Ctrl, Alt, Shift or Win.`);
    mods |= m;
  }
  if (!(mods & (MODS.ctrl | MODS.alt | MODS.win)))
    throw new Error('Include Ctrl, Alt or Win so the hotkey doesn\'t block normal typing.');
  const vk = keyCode(key);
  if (vk == null) throw new Error(`"${key}" can't be used. Pick a letter, a number or F1–F24.`);
  const names = ORDER.filter(n => mods & MODS[n.toLowerCase()]);
  const keyName = /^([a-z0-9]|f\d{1,2})$/i.test(key) ? key.toUpperCase() : key;
  return { text: [...names, keyName].join('+'), mods, vk };
}

module.exports = { parseHotkey, DEFAULT_HOTKEY };
