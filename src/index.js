'use strict';

// Entry point.
// • npm start       → starts the bot (requires config from wizard)
// • npm run setup   → runs the setup wizard (same as --setup flag)

const os = require('os');

// Windows-only guard
if (os.platform() !== 'win32') {
  console.error('Error: This bot requires Windows (WASAPI process loopback is Windows-only).');
  process.exit(1);
}

const args = process.argv.slice(2);
const selfTestArg = args.find(a => a === '--self-test' || a.startsWith('--self-test='));

if (selfTestArg) {
  require('./selftest').runSelfTest(selfTestArg);
} else if (args.includes('--setup')) {
  const { runWizard } = require('./wizard/wizard');
  runWizard().catch(err => {
    console.error('Wizard error:', err);
    process.exit(1);
  });
} else {
  startBot();
}

async function startBot() {
  // A long-running streaming bot must not die because one fire-and-forget
  // promise (e.g. an expired Discord interaction token) rejected unhandled.
  process.on('unhandledRejection', err => {
    console.error('[fatal-averted] Unhandled promise rejection:', err);
  });

  const launcher = require('./ui/launcher');
  const noWindow = args.includes('--no-window') || process.env.NO_UI_WINDOW === '1';

  // One bot per Windows user: if it is already running, just bring its
  // window back and exit instead of logging the same bot in twice.
  const running = await launcher.findRunningInstance();
  if (running) {
    console.log('The bot is already running — opening its window.');
    if (!noWindow && !(await launcher.showRunningWindow(running))) launcher.openWindow(running);
    return;
  }

  const runtime     = require('./bot/runtime');
  const { session } = require('./core/session');
  const { initVolumeFromConfig } = require('./audio/volume');
  const actions     = require('./ui/actions');
  const tray        = require('./ui/tray');
  const { startUiServer, broadcastStatus } = require('./ui/server');
  const prefs       = require('./ui/prefs');
  const { hasUsableToken, loadConfig, configExists } = require('./config/config');

  initVolumeFromConfig();
  require('./audio/local-quiet').setEnabled((() => { try { return loadConfig().quietLocally !== false; } catch { return true; } })());
  await require('./audio/local-quiet').recoverAtStartup().catch(() => {});

  // ── Graceful shutdown ────────────────────────────────────────────────────────
  let shuttingDown = false;
  async function shutdown(reason) {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`\n${reason} — shutting down gracefully…`);
    launcher.clearLock();
    tray.stopTray();
    await runtime.stop();
    process.exit(0);
  }
  process.on('SIGINT',  () => shutdown('SIGINT received'));
  process.on('SIGTERM', () => shutdown('SIGTERM received'));
  process.on('exit',    () => launcher.clearLock());

  // The UI comes first: it is where first-time setup happens, and where a
  // login failure is explained.
  const url = await startUiServer({ onShutdown: () => shutdown('Quit from the app window') });
  if (url) {
    launcher.writeLock(url, Number(new URL(url).port));
    if (!noWindow) launcher.openWindow(url);

    // Tray icon: the way back to the window once it is closed (and the only
    // visible sign of the bot when it started hidden at sign-in).
    tray.startTray({
      onOpen: () => launcher.openWindow(url),
      onQuit: () => shutdown('Quit from the tray'),
      onMute: () => { actions.setMuted(); broadcastStatus(); },
    });
    prefs.initPrefs({ getClient: runtime.getClient, getSessionStatus: () => session.status })
      .catch(err => console.warn('[ui] Preferences:', err.message));
    setInterval(() => {
      const s = actions.getStatus();
      const live = s.session === 'streaming';
      const tip = live
        ? `Live: ${s.source?.name ?? 'app'} → #${s.channel?.name ?? 'voice'}`
        : s.session === 'waiting' ? `Waiting for ${s.waiting?.exe ?? 'the app'} to reopen`
        : s.bot.phase === 'setup' ? 'Discord App Audio Bot (click to finish setup)'
        : s.bot.phase === 'error' ? 'Discord App Audio Bot (needs attention)'
        : 'Discord App Audio Bot (off air)';
      tray.updateTray({ tip: s.muted && live ? `${tip} (muted)` : tip, live, muted: s.muted });
    }, 1000).unref();
  }

  const configured = configExists() && hasUsableToken() && (() => {
    try { const c = loadConfig(); return !!(c.guildId && c.applicationId); } catch { return false; }
  })();

  if (!configured) {
    if (!url) {
      console.error('No usable config and the app window could not start. Run `npm run setup`.');
      process.exit(1);
    }
    console.log('No usable config yet — finish setup in the app window.');
    return;
  }

  try {
    await runtime.start();
  } catch (err) {
    // Already explained in the UI; keep running so it can be fixed there.
    if (!url) process.exit(1);
  }
}
