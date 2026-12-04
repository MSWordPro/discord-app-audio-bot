'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { createFollower, followAction } = require('../src/bot/follow');

const ME = '111111111111111111';
const BOT = '999999999999999999';

// A tiny fake Discord world: one guild, voice channels A and B.
function world({ follow = ME, autoLeave = true, hasSource = true } = {}) {
  const client = new EventEmitter();
  client.user = { id: BOT };
  const members = new Map();            // userId -> { channelId, bot }
  const channel = id => ({
    id, name: id, guild,
    permissionsFor: () => ({ has: () => true }),
    get members() {
      const m = new Map();
      for (const [uid, v] of members) if (v.channelId === id) m.set(uid, { id: uid, user: { bot: v.bot } });
      return m;
    },
  });
  const guild = {
    name: 'G', members: { me: {}, cache: new Map() },
    voiceStates: { cache: { get: uid => {
      const v = members.get(uid);
      return v?.channelId ? { channelId: v.channelId, channel: channel(v.channelId) } : undefined;
    } } },
  };
  client.guilds = { cache: new Map([['g', guild]]) };
  client.channels = { cache: { get: id => (id ? channel(id) : undefined) } };
  client.users = { cache: new Map() };

  const state = { connection: null, targetPid: hasSource ? 42 : null };
  const calls = [];
  const session = {
    status: 'idle',
    async join(ch) { calls.push(['join', ch.id]); state.connection = { joinConfig: { channelId: ch.id } }; members.set(BOT, { channelId: ch.id, bot: true }); this.status = 'streaming'; },
    async leave() { calls.push(['leave']); state.connection = null; members.delete(BOT); this.status = 'idle'; },
  };
  const pending = [];
  const timers = {
    setTimeout: (fn, ms) => { const t = { fn, ms }; pending.push(t); return t; },
    clearTimeout: t => { const i = pending.indexOf(t); if (i >= 0) pending.splice(i, 1); },
  };
  const cfg = { followUserId: follow, autoLeave };
  const quiet = { log() {}, warn() {} };
  const f = createFollower({ session, state, getConfig: () => cfg, timers, log: quiet });
  f.attach(client);

  // Move a user and fire the event the way discord.js does.
  const move = async (uid, to, bot = false) => {
    const from = members.get(uid)?.channelId ?? null;
    if (to) members.set(uid, { channelId: to, bot }); else members.delete(uid);
    client.emit('voiceStateUpdate',
      { id: uid, channelId: from },
      { id: uid, channelId: to, channel: to ? channel(to) : null });
    await new Promise(r => setImmediate(r));
  };
  const fire = async () => { const t = pending.shift(); t.fn(); await new Promise(r => setImmediate(r)); return t.ms; };
  return { f, move, calls, pending, fire, state, session, cfg, members };
}

test('followAction decides from the followed person\'s move', () => {
  assert.equal(followAction({ from: null, to: 'A', botChannel: null, hasSource: true }), 'join');
  assert.equal(followAction({ from: 'A', to: 'B', botChannel: 'A', hasSource: true }), 'join');
  assert.equal(followAction({ from: 'A', to: 'A', botChannel: 'A', hasSource: true }), null, 'mute/deafen');
  assert.equal(followAction({ from: 'B', to: 'A', botChannel: 'A', hasSource: true }), null, 'already there');
  assert.equal(followAction({ from: null, to: 'A', botChannel: null, hasSource: false }), 'no-source');
  assert.equal(followAction({ from: 'A', to: null, botChannel: 'A', hasSource: true }), 'leave-soon');
  assert.equal(followAction({ from: 'B', to: null, botChannel: 'A', hasSource: true }), null, 'left somewhere else');
});

test('joins and moves with the followed person, ignores others', async () => {
  const w = world();
  await w.move('222222222222222222', 'A');
  assert.deepEqual(w.calls, []);
  await w.move(ME, 'A');
  await w.move(ME, 'B');
  assert.deepEqual(w.calls, [['join', 'A'], ['join', 'B']]);
});

test('leaves after the grace period when they leave voice, unless they come back', async () => {
  const w = world({ autoLeave: false });
  await w.move(ME, 'A');
  await w.move(ME, null);
  assert.equal(w.pending.length, 1);
  await w.move(ME, 'A');                          // quick reconnect
  assert.equal(w.pending.length, 0, 'rejoining cancels the leave');
  await w.move(ME, null);
  assert.equal(await w.fire(), 15_000);
  assert.deepEqual(w.calls.at(-1), ['leave']);
});

test('does nothing without a source, and sync() catches up once there is one', async () => {
  const w = world({ hasSource: false });
  await w.move(ME, 'A');
  assert.deepEqual(w.calls, []);
  w.state.targetPid = 7;
  await w.f.sync();
  assert.deepEqual(w.calls, [['join', 'A']]);
});

test('sync() leaves a busy bot alone unless asked to move', async () => {
  const w = world({ follow: null });
  await w.move(ME, 'B');
  await w.session.join({ id: 'A', name: 'A' });  // streaming elsewhere by hand
  w.cfg.followUserId = ME;
  assert.equal(await w.f.sync(), false);
  assert.equal(await w.f.sync({ move: true }), true);
  assert.deepEqual(w.calls.at(-1), ['join', 'B']);
});

test('leaves a minute after the last listener goes, cancelled if someone returns', async () => {
  const w = world({ follow: null });
  await w.session.join({ id: 'A', name: 'A' });
  await w.move('333333333333333333', 'A');
  await w.move('333333333333333333', null);
  assert.equal(w.pending.length, 1);
  await w.move('444444444444444444', 'A');
  assert.equal(w.pending.length, 0, 'someone came back');
  await w.move('444444444444444444', 'C');
  assert.equal(await w.fire(), 60_000);
  assert.deepEqual(w.calls.at(-1), ['leave']);
});

test('leave-when-empty can be turned off and never fires for an empty channel joined on purpose', async () => {
  const w = world({ follow: null, autoLeave: false });
  await w.session.join({ id: 'A', name: 'A' });
  await w.move('333333333333333333', 'A');
  await w.move('333333333333333333', null);
  assert.equal(w.pending.length, 0);
  w.cfg.autoLeave = true;
  await w.session.join({ id: 'B', name: 'B' });
  assert.equal(w.pending.length, 0, 'nobody left, so no timer');
});
