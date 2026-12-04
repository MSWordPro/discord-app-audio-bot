'use strict';

// App icons for the source picker, keyed by process name.
//
// The native helper's `icons` subcommand extracts them from exe paths that
// `list-processes` reported. The browser only ever sends process *names*;
// they are mapped to paths from the last listing here, so the UI can't ask
// the helper to read arbitrary files. Older helper builds without `icons`
// (or processes with no readable path) fall back to one PowerShell call.

const { spawn } = require('child_process');
const path = require('path');

const HELPER = path.join(__dirname, '../../native/bin/AudioCapture.exe');

const cache = new Map();     // name(lowercase) → data URL | null
const knownPaths = new Map(); // name(lowercase) → exe path, from the latest listing

/** Remember exe paths from a list-processes result. */
function rememberPaths(procs) {
  for (const p of procs) {
    if (p.path) knownPaths.set(p.name.toLowerCase(), p.path);
  }
}

function runJson(exe, args, input, timeoutMs = 15000) {
  return new Promise(resolve => {
    let out = '';
    let child;
    try {
      child = spawn(exe, args, { windowsHide: true });
    } catch { return resolve(null); }
    const timer = setTimeout(() => { try { child.kill(); } catch (_) {} }, timeoutMs);
    child.stdout.on('data', d => out += d);
    child.on('error', () => { clearTimeout(timer); resolve(null); });
    child.on('close', code => {
      clearTimeout(timer);
      if (code !== 0) return resolve(null);
      try { resolve(JSON.parse(out.trim() || '{}')); } catch { resolve(null); }
    });
    child.stdin.end(input);
  });
}

async function fromHelper(paths) {
  return (await runJson(HELPER, ['icons'], JSON.stringify(paths))) || {};
}

const PS_SCRIPT = `
$ErrorActionPreference = 'SilentlyContinue'
Add-Type -AssemblyName System.Drawing
$names = [Console]::In.ReadToEnd() | ConvertFrom-Json
$out = @{}
foreach ($n in $names) {
  $p = Get-Process -Name $n | Where-Object { $_.Path } | Select-Object -First 1
  if (-not $p) { continue }
  try {
    $bmp = [System.Drawing.Icon]::ExtractAssociatedIcon($p.Path).ToBitmap()
    $ms  = New-Object System.IO.MemoryStream
    $bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
    $out[$n] = [Convert]::ToBase64String($ms.ToArray())
  } catch {}
}
$out | ConvertTo-Json -Compress
`;
const PS_ENCODED = Buffer.from(PS_SCRIPT, 'utf16le').toString('base64');

async function fromPowerShell(names) {
  const res = await runJson('powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', PS_ENCODED],
    JSON.stringify(names));
  return res || {};
}

let inflight = Promise.resolve();

/** Returns { name: dataUrl } for the names that have an icon. */
async function getIcons(names) {
  const unique = [...new Set(names.filter(n => typeof n === 'string' && n.length > 0 && n.length < 260))];
  const missing = unique.filter(n => !cache.has(n.toLowerCase()));

  if (missing.length) {
    // Serialize batches so two picker opens don't spawn overlapping extractors.
    inflight = inflight.then(async () => {
      const still = missing.filter(n => !cache.has(n.toLowerCase()));
      if (!still.length) return;

      const byPath = new Map(); // path → [names]
      for (const n of still) {
        const p = knownPaths.get(n.toLowerCase());
        if (p) byPath.set(p, [...(byPath.get(p) || []), n]);
      }
      const found = new Map();
      if (byPath.size) {
        const res = await fromHelper([...byPath.keys()]);
        for (const [p, b64] of Object.entries(res))
          for (const n of byPath.get(p) || []) found.set(n.toLowerCase(), b64);
      }

      const leftover = still.filter(n => !found.has(n.toLowerCase()));
      if (leftover.length) {
        const res = await fromPowerShell(leftover);
        for (const [n, b64] of Object.entries(res)) found.set(n.toLowerCase(), b64);
      }

      for (const n of still) {
        const b64 = found.get(n.toLowerCase());
        cache.set(n.toLowerCase(), b64 ? `data:image/png;base64,${b64}` : null);
      }
    });
    await inflight;
  }

  const result = {};
  for (const n of unique) {
    const v = cache.get(n.toLowerCase());
    if (v) result[n] = v;
  }
  return result;
}

module.exports = { getIcons, rememberPaths };
