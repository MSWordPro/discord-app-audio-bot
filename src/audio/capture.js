'use strict';

const { spawn } = require('child_process');
const EventEmitter = require('events');
const path = require('path');

// Path to the native helper executable
const HELPER = path.join(__dirname, '../../native/bin/AudioCapture.exe');

/**
 * Run the helper with "list-processes" and return parsed JSON.
 */
async function listProcesses() {
  return new Promise((resolve, reject) => {
    const child = spawn(HELPER, ['list-processes'], { windowsHide: true });

    let stdout = '';
    let stderr = '';

    child.stdout.on('data', chunk => stdout += chunk);
    child.stderr.on('data', chunk => stderr += chunk);

    child.on('close', code => {
      if (code !== 0) {
        return reject(new Error(`list-processes failed (${code}): ${stderr.trim()}`));
      }
      try {
        resolve(JSON.parse(stdout));
      } catch (err) {
        reject(new Error(`Failed to parse process list: ${err.message}`));
      }
    });

    child.on('error', err => {
      if (err.code === 'ENOENT') {
        reject(new Error(`Native helper not found at: ${HELPER}`));
      } else {
        reject(err);
      }
    });
  });
}

/**
 * Ask the helper to wait for a left‑click and return the window info.
 * Pass timeoutMs to kill the picker and reject if nothing is clicked in time.
 */
async function pickWindow(timeoutMs = 0) {
  return new Promise((resolve, reject) => {
    const child = spawn(HELPER, ['pick-window'], { windowsHide: true });

    let stdout = '';
    let timer = null;

    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        try { child.kill(); } catch (_) {}
        reject(new Error(`Timed out — no window clicked within ${Math.round(timeoutMs / 1000)} s`));
      }, timeoutMs);
    }

    child.stdout.on('data', chunk => stdout += chunk);

    // Forward STATUS: lines to stderr so the wizard can show them
    child.stderr.on('data', chunk => process.stderr.write(chunk));

    child.on('close', code => {
      if (timer) clearTimeout(timer);
      if (code !== 0) {
        return reject(new Error(`pick-window failed (exit ${code})`));
      }
      try {
        resolve(JSON.parse(stdout.trim()));
      } catch (err) {
        reject(new Error(`Failed to parse pick-window result: ${err.message}`));
      }
    });

    child.on('error', err => {
      if (timer) clearTimeout(timer);
      if (err.code === 'ENOENT') {
        reject(new Error(`Native helper not found at: ${HELPER}`));
      } else {
        reject(err);
      }
    });
  });
}

/**
 * CaptureSession manages a single AudioCapture.exe instance.
 * Emits:
 *   - "data"   → PCM audio chunks
 *   - "status" → STATUS: messages
 *   - "error"  → errors
 *   - "close"  → when the helper exits
 */
class CaptureSession extends EventEmitter {
  constructor() {
    super();
    this._proc = null;
    this._stdout = null;
    this._active = false;
    this._closed = false;
  }

  get active() {
    return this._active;
  }

  // True once the helper process has exited ('close' has fired).
  get closed() {
    return this._closed;
  }

  get stream() {
    return this._stdout;
  }

  /**
   * Start capturing audio from a process ID.
   */
  start(pid, excludeTree = false) {
    if (this._active) {
      throw new Error('A capture session is already active. Call stop() first.');
    }
    if (this._closed) {
      throw new Error('This capture session has already closed. Create a new one.');
    }

    const args = ['capture', '--pid', String(pid)];
    if (excludeTree) args.push('--exclude-tree');
    if (process.env.DEBUG_AUDIO) args.push('--verbose');

    const child = spawn(HELPER, args, {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe']
    });

    this._proc = child;
    this._stdout = child.stdout;
    this._active = true;

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', chunk => {
      const lines = chunk.split(/\r?\n/).filter(Boolean);
      for (const line of lines) {
        if (line.startsWith('STATUS:')) {
          this.emit('status', line.slice(7).trim());
        } else if (line.startsWith('ERROR:')) {
          this.emit('error', new Error(line.slice(6).trim()));
        } else {
          this.emit('status', line);
        }
      }
    });

    child.on('close', code => {
      this._active = false;
      this._closed = true;
      this._proc = null;
      if (code !== 0 && code !== null) {
        this.emit(
          'error',
          new Error(
            `AudioCapture.exe exited with code ${code}. The target process may have closed or lost audio access.`
          )
        );
      }
      this.emit('close');
    });

    child.on('error', err => {
      this._active = false;
      this._closed = true;
      this._proc = null;
      if (err.code === 'ENOENT') {
        this.emit(
          'error',
          new Error(
            `Native helper not found at: ${HELPER}\n` +
            'Please build it or download the prebuilt binary.'
          )
        );
      } else {
        this.emit('error', err);
      }
      this.emit('close');
    });

    return child.stdout;
  }

  /**
   * Stop the capture session gracefully.
   * Returns a promise that resolves once the helper has exited
   * (immediately if it already has — safe to await on any session).
   */
  stop() {
    if (this._closed || !this._proc) return Promise.resolve();

    const child = this._proc;
    this._active = false;

    const done = new Promise(resolve => this.once('close', resolve));

    // Graceful: closing stdin signals the helper to exit; kill as fallback.
    try { child.stdin.end(); } catch (_) {}
    const killTimer = setTimeout(() => {
      try { child.kill(); } catch (_) {}
    }, 200);
    killTimer.unref();

    // Never hang a caller even if 'close' somehow doesn't arrive.
    const safety = new Promise(resolve => {
      const t = setTimeout(resolve, 1500);
      t.unref();
    });

    return Promise.race([done, safety]);
  }
}

module.exports = {
  CaptureSession,
  listProcesses,
  pickWindow
};
