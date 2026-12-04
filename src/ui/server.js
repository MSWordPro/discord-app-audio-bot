'use strict';

const express    = require('express');
const { WebSocketServer } = require('ws');
const http       = require('http');
const crypto     = require('crypto');
const { state }  = require('../bot/client');
const { readLevels } = require('../audio/pipeline');
const actions    = require('./actions');
const { getIcons } = require('./icons');
const autostart  = require('./autostart');
const prefs      = require('./prefs');
const tray       = require('./tray');

const PORT = Number(process.env.UI_PORT) || 3000;

// ── Access control ───────────────────────────────────────────────────────────
// The UI can drive the bot, change its token and mirror the console, so even
// though it only binds to 127.0.0.1 it must not be reachable by arbitrary web
// pages (DNS rebinding) or other local users' scripts. Three layers:
//   1. Host header must be a localhost form of our port (kills DNS rebinding).
//   2. Origin header, when present, must match the same (kills CSRF).
//   3. /api and the WebSocket require a per-launch bearer token that is only
//      handed out in the UI URL (console + the app window the launcher opens).
const AUTH_TOKEN = crypto.randomBytes(24).toString('base64url');

const ALLOWED_HOSTS = new Set([
  `localhost:${PORT}`,
  `127.0.0.1:${PORT}`,
  `[::1]:${PORT}`,
]);

function hostAllowed(host) {
  return typeof host === 'string' && ALLOWED_HOSTS.has(host.toLowerCase());
}

function originAllowed(origin) {
  try {
    const url = new URL(origin);
    return url.protocol === 'http:' && hostAllowed(url.host);
  } catch {
    return false;
  }
}

function tokenMatches(candidate) {
  if (typeof candidate !== 'string' || candidate.length === 0) return false;
  const a = crypto.createHash('sha256').update(candidate).digest();
  const b = crypto.createHash('sha256').update(AUTH_TOKEN).digest();
  return crypto.timingSafeEqual(a, b);
}

const wsClients = new Set();

// ── Log interception ─────────────────────────────────────────────────────────
// Mirror console output to connected windows, and keep a short backlog so a
// window opened later still shows what happened at startup.
const _log   = console.log.bind(console);
const _error = console.error.bind(console);
const _warn  = console.warn.bind(console);
const backlog = [];

function broadcast(msg) {
  const raw = JSON.stringify(msg);
  for (const ws of wsClients) {
    if (ws.readyState === 1 /* OPEN */) ws.send(raw);
  }
}

function pushLog(level, args) {
  const entry = { type: 'log', level, ts: Date.now(), text: args.map(a => (a instanceof Error ? a.message : String(a))).join(' ') };
  backlog.push(entry);
  if (backlog.length > 300) backlog.shift();
  broadcast(entry);
}

function interceptConsole() {
  console.log   = (...a) => { _log(...a);   pushLog('info',  a); };
  console.error = (...a) => { _error(...a); pushLog('error', a); };
  console.warn  = (...a) => { _warn(...a);  pushLog('warn',  a); };
}

function broadcastStatus() {
  if (wsClients.size === 0) return;
  broadcast({ type: 'status', ...actions.getStatus() });
}

// Wrap an async handler: JSON result, errors as 400 with a readable message.
const handle = fn => async (req, res) => {
  try {
    const result = await fn(req);
    broadcastStatus();
    res.json(result ?? { ok: true });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
};

// ── Server setup ─────────────────────────────────────────────────────────────
/**
 * Start the UI server. Resolves with the full UI URL (including the key)
 * once listening, or null if the port is taken.
 */
function startUiServer({ onShutdown } = {}) {
  interceptConsole();

  const app    = express();
  const server = http.createServer(app);
  const wss    = new WebSocketServer({ noServer: true });

  app.disable('x-powered-by');
  app.use((req, res, next) => {
    if (!hostAllowed(req.headers.host)) return res.status(403).send('Forbidden');
    if (req.headers.origin && !originAllowed(req.headers.origin))
      return res.status(403).send('Forbidden');
    res.set('Cache-Control', 'no-store');
    next();
  });

  app.use(express.json({ limit: '16kb' }));

  app.use('/api', (req, res, next) => {
    const auth   = req.headers.authorization ?? '';
    const bearer = auth.startsWith('Bearer ') ? auth.slice(7) : '';
    if (!tokenMatches(bearer)) {
      return res.status(401).json({
        error: 'This window has an expired key. Close it and start the bot again.',
      });
    }
    next();
  });

  app.use(express.static(require('../paths').PUBLIC_DIR));

  // ── Read ────────────────────────────────────────────────────────────────────
  app.get('/api/status',   handle(() => actions.getStatus()));
  app.get('/api/settings', handle(() => actions.getSettings()));
  app.get('/api/channels', handle(() => actions.listVoiceChannels()));
  app.get('/api/processes', handle(() => actions.processes()));
  app.post('/api/icons', handle(req => getIcons(Array.isArray(req.body?.names) ? req.body.names.slice(0, 200) : [])));

  // ── Streaming ───────────────────────────────────────────────────────────────
  app.post('/api/join',   handle(async req => ({ message: await actions.joinChannel(req.body?.channelId) })));
  app.post('/api/leave',  handle(async () => ({ message: await actions.leaveChannel() })));
  app.post('/api/source', handle(async req => {
    const { pid, name, title } = req.body ?? {};
    return { message: await actions.setSource(Number(pid), String(name ?? ''), String(title ?? '')) };
  }));
  app.post('/api/pick-window', handle(() => actions.pickByClick()));
  app.post('/api/volume', handle(req => ({ volume: actions.setVolume(req.body?.volume) })));
  app.post('/api/mute',   handle(req => ({ muted: actions.setMuted(typeof req.body?.muted === 'boolean' ? req.body.muted : undefined) })));
  app.get('/api/prefs',   handle(() => prefs.getPrefs()));
  app.post('/api/prefs',  handle(req => prefs.savePrefs(req.body ?? {})));
  app.get('/api/follow/people', handle(() => require('../bot/follow').follower().peopleInVoice()));
  // A second launch asks the running bot to bring its window back.
  app.post('/api/window/show', handle(() => ({ shown: tray.showWindow() })));

  // ── Setup + settings ────────────────────────────────────────────────────────
  app.post('/api/setup/token',    handle(req => actions.checkToken(req.body?.token)));
  app.post('/api/setup/guilds',   handle(() => actions.refreshGuilds()));
  app.post('/api/setup/channels', handle(req => actions.setupChannels(String(req.body?.guildId ?? ''))));
  app.post('/api/setup/cancel',   handle(() => { actions.cancelPendingToken(); }));
  app.post('/api/settings',       handle(req => actions.saveSettings(req.body ?? {})));
  app.get('/api/autostart',       handle(() => autostart.getAutostart()));
  app.post('/api/autostart',      handle(req => autostart.setAutostart(req.body?.enabled === true)));
  app.post('/api/commands',       handle(async () => ({ message: await actions.redeployCommands() })));

  app.post('/api/shutdown', (_req, res) => {
    res.json({ ok: true });
    broadcast({ type: 'shutdown' });
    setTimeout(() => onShutdown?.('UI'), 100);
  });

  // ── WebSocket (token + Host/Origin checked at upgrade) ─────────────────────
  server.on('upgrade', (req, socket, head) => {
    let ok = false;
    try {
      ok = hostAllowed(req.headers.host) &&
           (!req.headers.origin || originAllowed(req.headers.origin)) &&
           tokenMatches(new URL(req.url, 'http://localhost').searchParams.get('key') ?? '');
    } catch { ok = false; }

    if (!ok) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, ws => wss.emit('connection', ws, req));
  });

  wss.on('connection', ws => {
    wsClients.add(ws);
    ws.send(JSON.stringify({ type: 'status', ...actions.getStatus() }));
    ws.send(JSON.stringify({ type: 'backlog', entries: backlog }));
    ws.on('close', () => wsClients.delete(ws));
    ws.on('error', () => wsClients.delete(ws));
  });

  return new Promise(resolve => {
    server.on('error', err => {
      if (err.code === 'EADDRINUSE') {
        _warn(`[ui] Port ${PORT} is already in use — app window disabled. ` +
              'Set UI_PORT to use a different port.');
      } else {
        _error('[ui] Web UI failed to start:', err.message);
      }
      resolve(null);
    });

    server.listen(PORT, '127.0.0.1', () => {
      // Status every second (covers Discord-command changes); meter at 15 Hz.
      setInterval(broadcastStatus, 1000).unref();
      setInterval(() => {
        if (wsClients.size === 0) return;
        if (!state.player) { readLevels(); return; }
        const { l, r, limitDb, levelDb } = readLevels();
        broadcast({ type: 'levels', l, r, limitDb, levelDb });
      }, 66).unref();

      const url = `http://localhost:${PORT}/?key=${AUTH_TOKEN}`;
      _log(`[ui] App window → ${url}`);
      _log('[ui] The key changes every launch.');
      resolve(url);
    });
  });
}

module.exports = { startUiServer, broadcastStatus };
