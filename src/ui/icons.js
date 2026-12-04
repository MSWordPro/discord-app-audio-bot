'use strict';

// Extracts app icons for the source picker. One PowerShell call per batch of
// unknown names; results (including misses) are cached for the process
// lifetime. Names travel over stdin as JSON — never interpolated into a command.

const { spawn } = require('child_process');

const cache = new Map(); // name(lowercase) → data URL | null

const SCRIPT = `
$ErrorActionPreference = 'SilentlyContinue'
Add-Type -AssemblyName System.Drawing
$names = [Console]::In.ReadToEnd() | ConvertFrom-Json
$out = @{}
foreach ($n in $names) {
  $p = Get-Process -Name $n | Where-Object { $_.Path } | Select-Object -First 1
  if (-not $p) { continue }
  try {
    $icon = [System.Drawing.Icon]::ExtractAssociatedIcon($p.Path)
    $bmp  = $icon.ToBitmap()
    $ms   = New-Object System.IO.MemoryStream
    $bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
    $out[$n] = [Convert]::ToBase64String($ms.ToArray())
  } catch {}
}
$out | ConvertTo-Json -Compress
`;

const ENCODED = Buffer.from(SCRIPT, 'utf16le').toString('base64');

function extract(names) {
  return new Promise(resolve => {
    const child = spawn('powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', ENCODED],
      { windowsHide: true });
    let out = '';
    const timer = setTimeout(() => { try { child.kill(); } catch (_) {} }, 15000);
    child.stdout.on('data', d => out += d);
    child.on('error', () => { clearTimeout(timer); resolve({}); });
    child.on('close', () => {
      clearTimeout(timer);
      try { resolve(JSON.parse(out.trim() || '{}') || {}); } catch { resolve({}); }
    });
    child.stdin.end(JSON.stringify(names));
  });
}

let inflight = Promise.resolve();

/** Returns { name: dataUrl } for the names that have an icon. */
async function getIcons(names) {
  const unique = [...new Set(names.filter(n => typeof n === 'string' && n.length < 260))];
  const missing = unique.filter(n => !cache.has(n.toLowerCase()));

  if (missing.length) {
    // Serialize batches so two picker opens don't spawn overlapping shells.
    inflight = inflight.then(async () => {
      const still = missing.filter(n => !cache.has(n.toLowerCase()));
      if (!still.length) return;
      const found = await extract(still);
      const lower = Object.fromEntries(Object.entries(found).map(([k, v]) => [k.toLowerCase(), v]));
      for (const n of still) {
        const b64 = lower[n.toLowerCase()];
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

module.exports = { getIcons };
