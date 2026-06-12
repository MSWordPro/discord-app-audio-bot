'use strict';

// ─── Setup wizard ─────────────────────────────────────────────────────────────
//
// Walks a non-technical user through:
//  1. Verify native helper exists
//  2. Enter / validate bot token
//  3. Select guild
//  4. Select default voice channel
//  5. Select target process
//  6. Audio capture test
//  7. Save config + register slash commands
//
// Run via: npm run setup

const inquirer = require('inquirer');
const chalk    = require('chalk');
const { REST, Routes, Client, GatewayIntentBits } = require('discord.js');
const fs   = require('fs');
const path = require('path');

const { saveConfig, saveToken, getToken, loadConfig, configExists } = require('../config/config');
const { listProcesses, pickWindow, CaptureSession } = require('../audio/capture');

const HELPER = path.join(__dirname, '../../native/bin/AudioCapture.exe');

// ─── Helpers ──────────────────────────────────────────────────────────────────

function header(text) {
  console.log('\n' + chalk.bold.cyan('═'.repeat(60)));
  console.log(chalk.bold.cyan(`  ${text}`));
  console.log(chalk.bold.cyan('═'.repeat(60)));
}

function ok(msg)   { console.log(chalk.green('  ✓ ') + msg); }
function warn(msg) { console.log(chalk.yellow('  ⚠ ') + msg); }
function fail(msg) { console.log(chalk.red('  ✗ ') + msg); }
function info(msg) { console.log(chalk.gray('  → ') + msg); }

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

// ─── Step 1: Verify native helper ────────────────────────────────────────────

async function checkHelper() {
  header('Step 1 — Native audio helper');

  if (!fs.existsSync(HELPER)) {
    fail(`AudioCapture.exe not found at:\n     ${HELPER}`);
    console.log(`
  ${chalk.yellow('Build instructions (needs .NET 8 SDK):')}

    cd native\\AudioCapture
    dotnet publish -c Release -r win-x64 --self-contained true ^
      -p:PublishSingleFile=true -o ..\\bin

  Or download the prebuilt binary from the GitHub Releases page
  and place it at: ${HELPER}
`);
    process.exit(1);
  }

  ok(`AudioCapture.exe found.`);
}

// ─── Step 2: Bot token ────────────────────────────────────────────────────────

async function collectToken() {
  header('Step 2 — Bot token');

  info('Create a bot at https://discord.com/developers/applications');
  info('Then: Bot → Reset Token → copy the token below.');
  info('Enable "Server Members Intent" and "Message Content Intent" if needed.');
  console.log();

  // Show existing token hint if any
  let defaultToken = '';
  if (configExists()) {
    try { defaultToken = getToken(); } catch (_) {}
  }

  const { token } = await inquirer.prompt([{
    type:    'password',
    name:    'token',
    message: 'Bot token:',
    mask:    '*',
    default: defaultToken || undefined,
    validate: v => v.trim().length > 20 || 'Token looks too short.',
  }]);

  return token.trim();
}

// ─── Step 3: Validate token + pick guild ────────────────────────────────────

async function validateTokenAndPickGuild(token) {
  header('Step 3 — Server selection');

  info('Connecting to Discord…');

  let appId, guilds;
  try {
    const rest = new REST({ version: '10' }).setToken(token);
    const app  = await rest.get(Routes.currentApplication());
    appId      = app.id;
    ok(`Logged in as ${app.name} (${appId})`);

    // Fetch guilds the bot is in
    guilds = await rest.get(Routes.userGuilds());
  } catch (err) {
    if (err.code === 401)
      throw new Error('Invalid token — Discord rejected it. Double-check and try again.');
    throw new Error(`Discord API error: ${err.message}`);
  }

  if (guilds.length === 0) {
    warn('The bot is not in any server yet.');
    info(`Invite link: https://discord.com/oauth2/authorize?client_id=${appId}&scope=bot+applications.commands&permissions=3145728`);
    info('Open that URL, add the bot to your server, then press Enter to retry.');
    await inquirer.prompt([{ type: 'input', name: '_', message: 'Press Enter when done…' }]);
    return validateTokenAndPickGuild(token);
  }

  const { guildId } = await inquirer.prompt([{
    type:    'list',
    name:    'guildId',
    message: 'Which server should the bot use by default?',
    choices: guilds.map(g => ({ name: g.name, value: g.id })),
  }]);

  return { appId, guildId };
}

// ─── Step 4: Voice channel ───────────────────────────────────────────────────

async function pickVoiceChannel(token, guildId) {
  header('Step 4 — Default voice channel');

  const rest     = new REST({ version: '10' }).setToken(token);
  const channels = await rest.get(Routes.guildChannels(guildId));
  const voice    = channels.filter(c => c.type === 2); // GUILD_VOICE = 2

  if (voice.length === 0)
    throw new Error('No voice channels found in that server. Create one and re-run setup.');

  const { channelId } = await inquirer.prompt([{
    type:    'list',
    name:    'channelId',
    message: 'Default voice channel:',
    choices: voice.map(c => ({ name: `#${c.name}`, value: c.id })),
  }]);

  return channelId;
}

// ─── Step 5: Target process ──────────────────────────────────────────────────

async function pickTargetProcess() {
  header('Step 5 — Target application');

  const { method } = await inquirer.prompt([{
    type:    'list',
    name:    'method',
    message: 'How would you like to select the application to stream?',
    choices: [
      { name: 'Click on its window  (recommended)', value: 'click' },
      { name: 'Choose from a list of running processes', value: 'list' },
    ],
  }]);

  if (method === 'click') {
    return pickByClick();
  } else {
    return pickFromList();
  }
}

async function pickByClick() {
  console.log();
  console.log(chalk.bold.yellow('  Switch to the application you want to stream, then click anywhere on its window.'));
  console.log(chalk.gray('  (This terminal will detect the click automatically.)\n'));

  let proc;
  while (true) {
    try {
      proc = await pickWindow();
    } catch (err) {
      fail(`Could not detect click: ${err.message}`);
      process.exit(1);
    }

    console.log();
    ok(`Detected: ${chalk.bold(proc.title || proc.name)} (${proc.name}, PID ${proc.pid})`);
    console.log();

    const { confirm } = await inquirer.prompt([{
      type:    'list',
      name:    'confirm',
      message: 'Is this the right application?',
      choices: [
        { name: 'Yes, use this one', value: 'yes' },
        { name: 'No, let me click again', value: 'retry' },
        { name: 'No, show me the full list', value: 'list' },
      ],
    }]);

    if (confirm === 'yes')   return proc;
    if (confirm === 'list')  return pickFromList();
    // 'retry' — loop again
    console.log();
    console.log(chalk.bold.yellow('  Click on the correct window now…\n'));
  }
}

async function pickFromList() {
  info('Loading running processes…');

  let processes;
  try {
    processes = await listProcesses();
  } catch (err) {
    fail(`Could not list processes: ${err.message}`);
    process.exit(1);
  }

  const withTitle = processes.filter(p => p.title);
  const noTitle   = processes.filter(p => !p.title);

  const choices = [
    new inquirer.Separator('── Apps with windows ──'),
    ...withTitle.map(p => ({
      name:  `${p.name} — ${p.title} (PID ${p.pid})`,
      value: p,
    })),
    new inquirer.Separator('── Background processes ──'),
    ...noTitle.slice(0, 30).map(p => ({
      name:  `${p.name} (PID ${p.pid})`,
      value: p,
    })),
  ];

  const { proc } = await inquirer.prompt([{
    type:     'list',
    name:     'proc',
    message:  'Which application should the bot stream audio from?',
    choices,
    pageSize: 20,
  }]);

  return proc;
}

// ─── Step 6: Audio test ───────────────────────────────────────────────────────

async function audioTest(proc) {
  header('Step 6 — Audio capture test');

  info(`Testing capture from ${proc.name} (PID ${proc.pid}) for 3 seconds…`);
  info('Make sure the application is playing audio now.');
  console.log();

  const session  = new CaptureSession();
  let   received = 0;
  let   errMsg   = null;

  await new Promise((resolve) => {
    session.on('error', err => { errMsg = err.message; resolve(); });
    session.on('status', msg => info(msg));

    try {
      const stream = session.start(proc.pid);
      stream.on('data', chunk => { received += chunk.length; });
    } catch (err) {
      errMsg = err.message;
      resolve();
      return;
    }

    setTimeout(() => { session.stop(); resolve(); }, 3000);
  });

  if (errMsg) {
    fail(`Capture failed: ${errMsg}`);
    warn('The bot will still be configured, but audio may not work until this is fixed.');
    warn('Common causes:');
    warn('  • Windows build too old (need 20348+ / Windows 11)');
    warn('  • App is sandboxed (e.g. some UWP apps block loopback)');
    warn('  • App not producing audio — play something first');
    return false;
  }

  if (received === 0) {
    warn('No audio data received. The app may be silent.');
    warn('The config will be saved; try again once the app is playing audio.');
    return false;
  }

  const kbps = Math.round(received / 3 / 1024 * 8);
  ok(`Captured ${Math.round(received / 1024)} KB of PCM audio (~${kbps} kbps raw) — looks good!`);
  return true;
}

// ─── Step 7: Save + deploy ────────────────────────────────────────────────────

async function saveAndDeploy(token, appId, guildId, channelId, proc) {
  header('Step 7 — Saving configuration');

  // saveToken writes only tokenEncrypted; then saveConfig merges the rest
  saveToken(token);
  const existing = loadConfig();
  saveConfig({
    tokenEncrypted:        existing.tokenEncrypted,
    applicationId:         appId,
    guildId,
    defaultVoiceChannelId: channelId,
    targetProcessName:     proc.name,
  });

  ok('Config saved (token encrypted with Windows DPAPI — machine-specific).');

  info('Registering slash commands…');
  try {
    const rest     = new REST({ version: '10' }).setToken(token);
    const cmdsDir  = path.join(__dirname, '../bot/commands');
    const commands = fs
      .readdirSync(cmdsDir)
      .filter(f => f.endsWith('.js'))
      .map(f => require(`../bot/commands/${f}`).data.toJSON());

    await rest.put(
      Routes.applicationGuildCommands(appId, guildId),
      { body: commands }
    );
    ok(`${commands.length} slash commands registered in guild ${guildId}.`);
  } catch (err) {
    warn(`Could not auto-register commands: ${err.message}`);
    warn('Run `npm run deploy-commands` manually.');
  }
}

// ─── Main ────────────────────────────────────────────────────────────────────

async function runWizard() {
  console.clear();
  console.log(chalk.bold.magenta('\n  Discord App Audio Bot — Setup Wizard\n'));

  try {
    await checkHelper();

    const token                      = await collectToken();
    const { appId, guildId }         = await validateTokenAndPickGuild(token);
    const channelId                  = await pickVoiceChannel(token, guildId);
    const proc                       = await pickTargetProcess();
    const audioOk                    = await audioTest(proc);
    await saveAndDeploy(token, appId, guildId, channelId, proc);

    header('Done!');
    ok('Setup complete.');
    console.log(`
  ${chalk.bold('How to start the bot:')}

    npm start

  ${chalk.bold('In Discord:')}

    /source ${proc.name}    — confirm (or change) the audio source
    /join                   — join the default voice channel
    /status                 — see what the bot is doing
    /leave                  — disconnect

  ${audioOk ? chalk.green('  Audio test passed — you should hear audio immediately after /join.') : chalk.yellow('  Audio test had warnings — check them above before /join.')}
`);

  } catch (err) {
    console.log('\n' + chalk.red(`Setup failed: ${err.message}`));
    process.exit(1);
  }
}

module.exports = { runWizard };
