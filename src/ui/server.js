'use strict';

const express    = require('express');
const { WebSocketServer } = require('ws');
const http       = require('http');
const path       = require('path');
const crypto     = require('crypto');
const { state }  = require('../bot/client');
const { listProcesses } = require('../audio/capture');
const { loadConfig }    = require('../config/config');
const { setBotClient, joinChannel, leaveChannel, setSource } = require('./actions');

const PORT = Number(process.env.UI_PORT) || 3000;

// ── Access control ───────────────────────────────────────────────────────────
// The UI can drive the bot and mirror the console, so even though it only
// binds to 127.0.0.1 it must not be reachable by arbitrary web pages (DNS
// rebinding) or other local users' scripts. Three layers:
//   1. Host header must be a localhost form of our port (kills DNS rebinding).
//   2. Origin header, when present, must match the same (kills CSRF).
//   3. /api and the WebSocket require a per-launch bearer token that is only
//      printed to the bot console as part of the UI URL.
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

// Set of connected WebSocket clients
const wsClients = new Set();

// Saved reference so getStatus() can look up channel names
let botClient = null;

// ── Log interception ─────────────────────────────────────────────────────────
// Capture every console.log / console.error from anywhere in the process and
// forward it to connected browser tabs so the UI log stays live.
const _log   = console.log.bind(console);
const _error = console.error.bind(console);
const _warn  = console.warn.bind(console);

function broadcast(msg) {
  const raw = JSON.stringify(msg);
  for (const ws of wsClients) {
    if (ws.readyState === 1 /* OPEN */) ws.send(raw);
  }
}

function interceptConsole() {
  console.log = (...args) => {
    _log(...args);
    broadcast({ type: 'log', level: 'info', text: args.map(String).join(' ') });
  };
  console.error = (...args) => {
    _error(...args);
    broadcast({ type: 'log', level: 'error', text: args.map(String).join(' ') });
  };
  console.warn = (...args) => {
    _warn(...args);
    broadcast({ type: 'log', level: 'warn', text: args.map(String).join(' ') });
  };
}

// ── Status helper ────────────────────────────────────────────────────────────
function getStatus() {
  let channelName = null;
  if (state.connection && botClient) {
    try {
      const cfg   = loadConfig();
      const guild = botClient.guilds.cache.get(cfg.guildId);
      if (guild && state.connection.joinConfig) {
        const ch = guild.channels.cache.get(state.connection.joinConfig.channelId);
        channelName = ch?.name ?? null;
      }
    } catch (_) {}
  }

  return {
    connected:   !!state.connection,
    streaming:   state.player != null,
    source:      state.targetName ?? (state.targetPid ? `PID ${state.targetPid}` : null),
    pid:         state.targetPid ?? null,
    channelName,
  };
}

function broadcastStatus() {
  if (wsClients.size === 0) return;
  broadcast({ type: 'status', ...getStatus() });
}

// ── Server setup ─────────────────────────────────────────────────────────────
function startUiServer(client) {
  botClient = client;
  setBotClient(client);
  interceptConsole();

  const app    = express();
  const server = http.createServer(app);
  const wss    = new WebSocketServer({ noServer: true });

  // Host/Origin validation on everything, including static files.
  app.use((req, res, next) => {
    if (!hostAllowed(req.headers.host)) return res.status(403).send('Forbidden');
    if (req.headers.origin && !originAllowed(req.headers.origin))
      return res.status(403).send('Forbidden');
    next();
  });

  app.use(express.json());

  // Bearer token on the whole API.
  app.use('/api', (req, res, next) => {
    const auth   = req.headers.authorization ?? '';
    const bearer = auth.startsWith('Bearer ') ? auth.slice(7) : '';
    if (!tokenMatches(bearer)) {
      return res.status(401).json({
        error: 'Unauthorized — open the web UI via the exact URL printed in the bot console.',
      });
    }
    next();
  });

  app.use(express.static(path.join(__dirname, 'public')));

  // ── REST API ────────────────────────────────────────────────────────────────

  app.get('/api/status', (_req, res) => {
    res.json(getStatus());
  });

  app.get('/api/processes', async (_req, res) => {
    try {
      const list = await listProcesses();
      // Windowed processes (those with a title) first
      const windowed = list.filter(p => p.title);
      const headless = list.filter(p => !p.title);
      res.json([...windowed, ...headless]);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post('/api/join', async (_req, res) => {
    try {
      const message = await joinChannel();
      broadcastStatus();
      res.json({ ok: true, message });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  app.post('/api/leave', async (_req, res) => {
    try {
      const message = await leaveChannel();
      broadcastStatus();
      res.json({ ok: true, message });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  app.post('/api/source', async (req, res) => {
    const { pid, name, title } = req.body ?? {};
    if (!pid) return res.status(400).json({ error: 'pid is required' });
    try {
      const message = await setSource(Number(pid), name, title);
      broadcastStatus();
      res.json({ ok: true, message });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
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
    // Send current state immediately on connect
    ws.send(JSON.stringify({ type: 'status', ...getStatus() }));
    ws.on('close', () => wsClients.delete(ws));
    ws.on('error', () => wsClients.delete(ws));
  });

  // The UI is a convenience — it must never take the bot down with it.
  server.on('error', err => {
    if (err.code === 'EADDRINUSE') {
      _warn(`[ui] Port ${PORT} is already in use — web UI disabled. ` +
            'Set UI_PORT to use a different port.');
    } else {
      _error('[ui] Web UI failed to start:', err.message);
    }
  });

  server.listen(PORT, '127.0.0.1', () => {
    // Push status updates every 2 s so Discord-command changes appear in the UI too
    setInterval(broadcastStatus, 2000);
    _log(`[ui] Web UI → http://localhost:${PORT}/?key=${AUTH_TOKEN}`);
    _log('[ui] The key changes every launch — open the UI via that exact URL.');
  });
}

module.exports = { startUiServer, broadcastStatus, getStatus };
