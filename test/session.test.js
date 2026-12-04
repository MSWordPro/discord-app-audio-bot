'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('events');
const { PassThrough } = require('stream');
const { state } = require('../src/bot/client');
const { AudioSessionService, chooseCandidate } = require('../src/core/session');

// ── chooseCandidate ──────────────────────────────────────────────────────────

test('chooseCandidate prefers the process playing audio, then a window', () => {
  const bg1   = { pid: 1, name: 'chrome', title: '' };
  const bg2   = { pid: 2, name: 'chrome', title: '' };
  const win   = { pid: 3, name: 'chrome', title: 'YouTube' };
  const audio = { pid: 4, name: 'chrome', title: '', audio: true };

  assert.equal(chooseCandidate([]), null);
  assert.equal(chooseCandidate([bg1]), bg1, 'a single process is unambiguous');
  assert.equal(chooseCandidate([bg1, bg2]), null, 'never guess among anonymous background processes');
  assert.equal(chooseCandidate([bg1, win, bg2]), win);
  assert.equal(chooseCandidate([bg1, win, audio]), audio, 'the one playing wins over the window');
  const audioWin = { ...win, audio: true };
  assert.equal(chooseCandidate([audio, audioWin]), audioWin, 'among playing ones, the windowed one');
});

// ── re-attach after the source app exits ────────────────────────────────────

function fakeConnection() {
  const c = new EventEmitter();
  c.state = { status: 'ready' };
  c.destroyed = false;
  c.destroy = () => { c.destroyed = true; c.state = { status: 'destroyed' }; };
  c.joinConfig = { channelId: '1' };
  return c;
}

function fakeCapture() {
  const cap = new EventEmitter();
  cap.stream = new PassThrough();
  cap.stopped = false;
  cap.stop = async () => { cap.stopped = true; };
  return cap;
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

// A session already streaming `exe` (pid 100) into a fake connection.
function streamingSession({ procs, startFails = () => false, waitLimitMs = 5000 }) {
  const svc = new AudioSessionService({
    findProcesses: async () => procs(),
    attach: () => ({ player: { stop() {} }, subscription: { unsubscribe() {} }, stats: { queuedBytes: 0, droppedBytesTotal: 0 } }),
    pollMs: 10,
    waitLimitMs,
  });
  const started = [];
  svc._startCapture = async pid => {
    if (startFails(pid)) throw new Error('ActivateAudioInterface failed: 0x88890004');
    started.push(pid);
    return fakeCapture();
  };

  const first = fakeCapture();
  Object.assign(state, {
    connection: fakeConnection(), player: { stop() {} }, capture: first,
    targetPid: 100, targetName: 'Spotify', targetExe: 'Spotify',
  });
  svc._status = 'streaming';
  return { svc, first, started };
}

test.afterEach(() => {
  Object.assign(state, { connection: null, player: null, capture: null, targetPid: null, targetName: null, targetExe: null });
});

test('when the source exits it stays in the channel and re-attaches on return', async () => {
  let running = [];
  const { svc, first, started } = streamingSession({ procs: () => running });
  const conn = state.connection;

  svc._handleCaptureError(first, new Error('Target process exited.'));
  await sleep(30);
  assert.equal(svc.status, 'waiting');
  assert.equal(state.connection, conn, 'still in the voice channel');
  assert.equal(conn.destroyed, false);
  assert.equal(first.stopped, true, 'old capture released');
  assert.equal(state.targetPid, null);
  assert.ok(svc.getWaiting().remainingMs > 0);

  running = [{ pid: 200, name: 'spotify', title: 'Spotify Premium' }]; // name match is case-insensitive
  await sleep(60);
  assert.equal(svc.status, 'streaming');
  assert.deepEqual(started, [200]);
  assert.equal(state.targetPid, 200);
  assert.equal(svc.getWaiting(), null);
});

test('keeps waiting while the reopened app has no audio session yet', async () => {
  let failing = true;
  const { svc, first } = streamingSession({
    procs: () => [{ pid: 300, name: 'Spotify', title: 'Spotify' }],
    startFails: () => failing,
  });

  svc._handleCaptureError(first, new Error('Target process exited.'));
  await sleep(60);
  assert.equal(svc.status, 'waiting', 'failed attach does not end the wait');

  failing = false;
  await sleep(60);
  assert.equal(svc.status, 'streaming');
});

test('gives up and leaves after the wait limit, notifying once', async () => {
  const { svc, first } = streamingSession({ procs: () => [], waitLimitMs: 40 });
  const conn = state.connection;
  const notes = [];
  svc._notify = err => notes.push(err.message);

  svc._handleCaptureError(first, new Error('Target process exited.'));
  await sleep(120);
  assert.equal(svc.status, 'idle');
  assert.equal(conn.destroyed, true, 'left the channel');
  assert.equal(state.connection, null);
  assert.equal(notes.length, 1);
});

test('leaving while waiting cancels the wait', async () => {
  let running = [];
  const { svc, first, started } = streamingSession({ procs: () => running });
  svc._handleCaptureError(first, new Error('Target process exited.'));
  await sleep(30);

  await svc.leave();
  assert.equal(svc.status, 'idle');
  running = [{ pid: 400, name: 'Spotify', title: 'Spotify' }];
  await sleep(50);
  assert.deepEqual(started, [], 'no re-attach after leaving');
});

test('a duplicate error for the same capture is ignored', async () => {
  const { svc, first } = streamingSession({ procs: () => [] });
  svc._handleCaptureError(first, new Error('Target process exited.'));
  svc._handleCaptureError(first, new Error('AudioCapture.exe exited with code 1.'));
  await sleep(30);
  assert.equal(svc.status, 'waiting', 'the exit-code error must not tear down the wait');
  await svc.leave();
});

test('other capture errors still leave the channel', async () => {
  const { svc, first } = streamingSession({ procs: () => [] });
  const conn = state.connection;
  svc._handleCaptureError(first, new Error('Device invalidated'));
  await sleep(30);
  assert.equal(svc.status, 'idle');
  assert.equal(conn.destroyed, true);
});

// ── a join that fails halfway must not leak ─────────────────────────────────

test('join releases the capture and leaves voice when wiring the stream fails', async () => {
  const conn = fakeConnection();
  const svc = new AudioSessionService({
    connect: async () => conn,
    attach: () => { throw new Error("Cannot find module '@discordjs/opus'"); },
  });
  const cap = fakeCapture();
  svc._startCapture = async () => cap;
  Object.assign(state, { targetPid: 100, targetName: 'Chrome', targetExe: 'chrome' });

  await assert.rejects(svc.join({ id: '1', guild: {} }), /@discordjs\/opus/);
  assert.equal(cap.stopped, true, 'capture stopped (restores the app volume on this PC)');
  assert.equal(conn.destroyed, true, 'left the voice channel');
  assert.equal(svc.status, 'idle');
  assert.equal(state.connection, null);
  assert.equal(state.capture, null);
});

test('join leaves voice when the capture cannot start', async () => {
  const conn = fakeConnection();
  const svc = new AudioSessionService({ connect: async () => conn });
  svc._startCapture = async () => { throw new Error('ActivateAudioInterface failed: 0x88890004'); };
  Object.assign(state, { targetPid: 100, targetName: 'Chrome', targetExe: 'chrome' });

  await assert.rejects(svc.join({ id: '1', guild: {} }), /0x88890004/);
  assert.equal(conn.destroyed, true);
  assert.equal(svc.status, 'idle');
});

test('a source swap that fails to wire releases the new capture', async () => {
  const { svc } = streamingSession({ procs: () => [] });
  const cap = fakeCapture();
  svc._startCapture = async () => cap;
  svc._attach = () => { throw new Error('encoder failed'); };

  await assert.rejects(svc.setTarget(200, 'Spotify', { exe: 'Spotify' }), /encoder failed/);
  assert.equal(cap.stopped, true);
  assert.equal(svc.status, 'connected', 'still in the channel, ready for another try');
});
