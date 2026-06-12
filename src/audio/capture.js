console.log(">>> CAPTURE.JS LOADED <<<");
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
  });
}

/**
 * Ask the helper to wait for a left‑click and return the window info.
 */
async function pickWindow() {
  return new Promise((resolve, reject) => {
    const child = spawn(HELPER, ['pick-window'], { windowsHide: true });

    let stdout = '';

    child.stdout.on('data', chunk => stdout += chunk);

    // Forward STATUS: lines to stderr so the wizard can show them
    child.stderr.on('data', chunk => process.stderr.write(chunk));

    child.on('close', code => {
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
    this._active = false;
  }

  get active() {
    return this._active;
  }

  get stream() {
    return this._proc?.stdout ?? null;
  }

  /**
   * Start capturing audio from a process ID.
   */
  start(pid, excludeTree = false) {
    if (this._active) {
      throw new Error('A capture session is already active. Call stop() first.');
    }

    const args = ['capture', '--pid', String(pid)];
    if (excludeTree) args.push('--exclude-tree');

    const child = spawn(HELPER, args, {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe']
    });

    this._proc = child;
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
    });

    return child.stdout;
  }

  /**
   * Stop the capture session gracefully.
   */
  stop() {
    if (!this._proc) return;

    try {
      this._proc.stdin.end();
    } catch (_) {}

    const child = this._proc;

    setTimeout(() => {
      try { child.kill(); } catch (_) {}
    }, 200);

    this._proc = null;
    this._active = false;
  }
}

module.exports = {
  CaptureSession,
  listProcesses,
  pickWindow
};
