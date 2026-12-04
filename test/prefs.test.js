'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { parseHotkey } = require('../src/ui/hotkey');
const { cleanTitle } = require('../src/bot/presence');

test('parseHotkey normalises and maps to RegisterHotKey arguments', () => {
  assert.deepEqual(parseHotkey('ctrl+alt+m'), { text: 'Ctrl+Alt+M', mods: 3, vk: 77 });
  assert.deepEqual(parseHotkey(' Alt + Ctrl + f5 '), { text: 'Ctrl+Alt+F5', mods: 3, vk: 0x74 });
  assert.deepEqual(parseHotkey('Win+Shift+0'), { text: 'Shift+Win+0', mods: 12, vk: 48 });
  assert.equal(parseHotkey(''), null);
  assert.equal(parseHotkey('off'), null);
});

test('parseHotkey refuses combos that would block normal typing', () => {
  assert.throws(() => parseHotkey('m'), /modifier/);
  assert.throws(() => parseHotkey('Shift+A'), /Ctrl, Alt or Win/);
  assert.throws(() => parseHotkey('Ctrl+Alt+%'), /can't be used/);
  assert.throws(() => parseHotkey('Hyper+M'), /not a modifier/);
});

test('now-playing text drops the browser name from window titles', () => {
  assert.equal(cleanTitle('Maybe My Baby | YouTube Music - Google Chrome'), 'Maybe My Baby | YouTube Music');
  assert.equal(cleanTitle('Lo-fi beats — Mozilla Firefox'), 'Lo-fi beats');
  assert.equal(cleanTitle('Artist - Song'), 'Artist - Song', 'a plain "A - B" title stays');
  assert.equal(cleanTitle(''), '');
});
