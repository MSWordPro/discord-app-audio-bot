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

if (args.includes('--setup')) {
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

  // libsodium-wrappers loads a WebAssembly module asynchronously.
  // @discordjs/voice needs it ready before it can encrypt voice UDP packets;
  // without this await the voice connection handshake silently stalls.
  const sodium = require('libsodium-wrappers');
  await sodium.ready;

  const { createClient, state } = require('./bot/client');
  const { registerEvents }      = require('./bot/events');
  const { session }             = require('./core/session');
  const { getToken, loadConfig, configExists } = require('./config/config');

  if (!configExists()) {
    console.error('No config found. Run `npm run setup` first.');
    process.exit(1);
  }

  let token, cfg;
  try {
    token = getToken();
    cfg   = loadConfig();
  } catch (err) {
    console.error('Config error:', err.message);
    process.exit(1);
  }

  const client = createClient();
  registerEvents(client);

  // Pre-populate state with saved target process name (PID resolved at /join time)
  if (cfg.targetProcessName)
    state.targetName = cfg.targetProcessName;

  // ── Resolve the saved process name to a live PID at startup ─────────────────
  // Non-fatal: user can always use /source to re-select.
  if (cfg.targetProcessName) {
    const { listProcesses } = require('./audio/capture');
    listProcesses()
      .then(async procs => {
        const name    = cfg.targetProcessName.toLowerCase();
        const matches = procs.filter(p => p.name.toLowerCase() === name);
        if (matches.length === 1) {
          // Unambiguous — safe to auto-resolve.
          const match = matches[0];
          await session.setTarget(match.pid, match.title || match.name);
          console.log(`Auto-resolved source: ${state.targetName} (PID ${state.targetPid})`);
        } else if (matches.length > 1) {
          // Multiple processes share the name (e.g. Chrome's many PIDs). Picking
          // the first would usually grab the wrong one (a GPU/background process,
          // not the audio renderer), so leave the PID unset and let the user pick.
          state.targetName = cfg.targetProcessName;
          console.warn(`${matches.length} processes named "${cfg.targetProcessName}" are running.`);
          console.warn('Use /source (no argument) to click the window you want to stream.');
        } else {
          console.warn(`Saved process "${cfg.targetProcessName}" is not running.`);
          console.warn('Open the app, then use /source to re-select it.');
        }
      })
      .catch(err => console.warn('Could not auto-resolve saved source:', err.message));
  }

  // ── Graceful shutdown ────────────────────────────────────────────────────────
  let shuttingDown = false;
  async function shutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`\n${signal} received — shutting down gracefully…`);
    await session.destroy();
    client.destroy();
    process.exit(0);
  }

  process.on('SIGINT',  () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  // Login
  try {
    await client.login(token);
  } catch (err) {
    if (err.code === 'TOKEN_INVALID')
      console.error('Bot token is invalid. Re-run `npm run setup` to update it.');
    else
      console.error('Login failed:', err.message);
    process.exit(1);
  }

  // Start web UI after login so the Discord client is ready for guild lookups
  const { startUiServer } = require('./ui/server');
  startUiServer(client);
}
