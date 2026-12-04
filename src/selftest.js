'use strict';

// `--self-test[=<file>]`: checks, offline, that everything streaming needs
// actually loads and works in THIS build. Run by scripts/build-exe.js on the
// finished exe, which refuses to ship a build that fails it.
//
// Why: v2.0.0–v2.2.0 shipped an exe that started fine but could not encode a
// single packet (prism-media's computed require() found no Opus encoder in
// the bundle). Starting the window proves nothing about audio; this does.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { PassThrough } = require('stream');

async function check(name, fn) {
  try { return { name, ok: true, info: await fn() }; }
  catch (e) { return { name, ok: false, error: String(e?.message ?? e).split('\n')[0] }; }
}

// 300 ms of a 440 Hz stereo tone, s16le 48 kHz (under the live buffer's cap).
function tone() {
  const frames = 14400, buf = Buffer.alloc(frames * 4);
  for (let i = 0; i < frames; i++) {
    const v = Math.round(Math.sin(2 * Math.PI * 440 * i / 48000) * 8000);
    buf.writeInt16LE(v, i * 4); buf.writeInt16LE(v, i * 4 + 2);
  }
  return buf;
}

async function encodePackets(n) {
  const pipeline = require('./audio/pipeline');
  const src = new PassThrough();
  const { resource } = pipeline.createPcmResource(src);
  src.write(tone());
  const out = [];
  const deadline = Date.now() + 5000;
  try {
    while (out.length < n) {
      if (Date.now() > deadline) throw new Error(`only ${out.length}/${n} Opus packets within 5 s`);
      const p = resource.playStream.read();
      if (p) out.push(p); else await new Promise(r => setTimeout(r, 5));
    }
    // Checked while alive: destroying the stream drops the native handle.
    const native = typeof resource.encoder?.encoder?.applyEncoderCTL === 'function';
    return { packets: out, native };
  } finally { src.destroy(); resource.playStream.destroy(); }
}

async function selfTest() {
  const results = [];
  results.push(await check('opus-encode', async () => {
    const { packets, native } = await encodePackets(10);
    if (!native) throw new Error('encoder is not the native @discordjs/opus one');
    return `${packets.length} packets, ${packets.reduce((a, p) => a + p.length, 0)} bytes, native encoder`;
  }));
  results.push(await check('bitrate-ctl', () => {
    const pipeline = require('./audio/pipeline');
    const before = pipeline.getOpusBitrate();
    pipeline.setOpusBitrate(384); pipeline.setOpusBitrate(before);
    return 'applyEncoderCTL available';
  }));
  results.push(await check('dave', () => {
    const v = require('@snazzah/davey').DAVE_PROTOCOL_VERSION;
    if (!v) throw new Error('no DAVE protocol version');
    return `protocol ${v}`;
  }));
  results.push(await check('voice-encryption', () => {
    if (!crypto.getCiphers().includes('aes-256-gcm')) throw new Error('aes-256-gcm missing');
    return 'aes-256-gcm';
  }));
  results.push(await check('helper', () => {
    const { HELPER } = require('./paths');
    const list = JSON.parse(execFileSync(HELPER, ['list-processes'], { windowsHide: true, timeout: 15000 }));
    if (!Array.isArray(list) || !list.length) throw new Error('empty process list');
    return `${list.length} processes`;
  }));
  results.push(await check('window-files', () => {
    const { PUBLIC_DIR } = require('./paths');
    if (!fs.existsSync(path.join(PUBLIC_DIR, 'index.html'))) throw new Error('index.html missing');
    return 'index.html';
  }));
  return { ok: results.every(r => r.ok), results };
}

async function runSelfTest(arg) {
  const file = arg.includes('=') ? arg.slice(arg.indexOf('=') + 1) : null;
  const report = await selfTest();
  const text = JSON.stringify(report, null, 2);
  if (file) fs.writeFileSync(file, text); else console.log(text);
  process.exit(report.ok ? 0 : 1);
}

module.exports = { selfTest, runSelfTest };
