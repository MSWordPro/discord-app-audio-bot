'use strict';

const { SlashCommandBuilder, MessageFlags, PermissionFlagsBits } = require('discord.js');
const { state } = require('../client');
const { listProcesses, pickWindow, CaptureSession } = require('../../audio/capture');
const { session } = require('../../core/session');

// Quick 3-second probe so a bad selection is reported now rather than at /join.
// Only used when not currently streaming — a live hot-swap verifies its own start.
function probeCapture(pid, durationMs = 3000) {
  return new Promise((resolve, reject) => {
    const test = new CaptureSession();
    let failed = null;
    test.on('error', err => { failed = err; });
    test.on('status', msg => {
      if (msg.includes('Capture started')) test.stop();
    });
    test.on('close', () => (failed ? reject(failed) : resolve()));
    try {
      test.start(pid);
    } catch (err) {
      return reject(err);
    }
    const timer = setTimeout(() => test.stop(), durationMs);
    timer.unref();
  });
}

module.exports = {
  data: new SlashCommandBuilder()
    .setName('source')
    .setDescription('Select the application to stream audio from')
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
    .addStringOption(opt =>
      opt.setName('app')
        .setDescription('Process name or PID (e.g. chrome.exe or 1234). Omit to click a window.')
        .setRequired(false)
    ),

  async execute(interaction) {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    const input = interaction.options.getString('app')?.trim();

    let match;

    if (!input) {
      // CLICK-TO-PICK
      await interaction.editReply(
        'Click on the application window on the host machine within 30 seconds…'
      );
      try {
        match = await pickWindow(30_000);
      } catch (err) {
        return interaction.editReply(`Window pick failed: ${err.message}`);
      }
    } else {
      // TYPED /source <app>
      let processes;
      try {
        processes = await listProcesses();
      } catch (err) {
        return interaction.editReply(`Could not list processes: ${err.message}`);
      }

      const numInput = parseInt(input, 10);
      if (!isNaN(numInput)) {
        match = processes.find(p => p.pid === numInput);
        if (!match)
          return interaction.editReply(`No process with PID ${numInput} found.`);
      } else {
        const query = input.toLowerCase().replace(/\.exe$/i, '');
        const hits = processes.filter(p =>
          p.name.toLowerCase().replace(/\.exe$/i, '').includes(query)
        );

        if (hits.length === 0)
          return interaction.editReply(
            `No running process matching "${input}" found. Make sure the app is open and try again.`
          );

        if (hits.length > 1) {
          const windowed = hits.filter(p => p.title);
          const headless = hits.filter(p => !p.title);

          const display = windowed.length > 0 ? windowed : hits;

          const list = display.slice(0, 10).map(p =>
            `• **${p.name}** — PID \`${p.pid}\`${p.title ? ` — ${p.title}` : ''}`
          ).join('\n');

          const hiddenNote = windowed.length > 0 && headless.length > 0
            ? `\n*(${headless.length} background process${headless.length > 1 ? 'es' : ''} with no window hidden)*`
            : '';

          return interaction.editReply(
            `Multiple matches for "${input}":\n${list}${hiddenNote}\n\n` +
            'Use `/source <pid>` to pick one, or use `/source` with no argument to click the window.'
          );
        }

        match = hits[0];
      }

      // Typed selection while not streaming: verify the capture works now.
      if (!state.connection) {
        try {
          await probeCapture(match.pid);
        } catch (err) {
          return interaction.editReply(
            `Cannot capture "${match.name}" (PID ${match.pid}): ${err.message}`
          );
        }
      }
    }

    const displayName = match.title || match.name;
    try {
      const { swapped } = await session.setTarget(match.pid, displayName, {
        notify: err => interaction.followUp({
          content: `Audio capture error: ${err.message} — stopped streaming and left the channel.`,
          flags: MessageFlags.Ephemeral,
        }).catch(() => {}),
      });

      await interaction.editReply(
        `Audio source set to **${displayName}** (PID ${match.pid}).` +
        (swapped ? ' Stream hot-swapped.' : ' Use `/join` to start streaming.')
      );
    } catch (err) {
      await interaction.editReply(`Audio swap failed: ${err.message}`);
    }
  },
};
