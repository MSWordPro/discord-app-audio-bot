'use strict';

const express    = require('express');
const { WebSocketServer } = require('ws');
const http       = require('http');
const path       = require('path');
const { state }  = require('../bot/client');
const { listProcesses } = require('../audio/capture');
const { loadConfig }    = require('../config/config');
const { setBotClient, joinChannel, leaveChannel, setSource } = require('./actions');

const PORT = 3000;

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
  broadcast({ type: 'status', ...getStatus() });
}

// ── Server setup ─────────────────────────────────────────────────────────────
function startUiServer(client) {
  botClient = client;
  setBotClient(client);
  interceptConsole();

  const app    = express();
  const server = http.createServer(app);
  const wss    = new WebSocketServer({ server });

  app.use(express.json());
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

  app.post('/api/leave', (_req, res) => {
    try {
      const message = leaveChannel();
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

  // ── WebSocket ───────────────────────────────────────────────────────────────
  wss.on('connection', ws => {
    wsClients.add(ws);
    // Send current state immediately on connect
    ws.send(JSON.stringify({ type: 'status', ...getStatus() }));
    ws.on('close', () => wsClients.delete(ws));
    ws.on('error', () => wsClients.delete(ws));
  });

  // Push status updates every 2 s so Discord-command changes appear in the UI too
  setInterval(broadcastStatus, 2000);

  server.listen(PORT, '127.0.0.1', () => {
    _log(`[ui] Web UI → http://localhost:${PORT}`);
  });
}

module.exports = { startUiServer, broadcastStatus, getStatus };
