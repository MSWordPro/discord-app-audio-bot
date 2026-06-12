'use strict';

const { SlashCommandBuilder, MessageFlags } = require('discord.js');
const { state } = require('../client');
const { listProcesses, pickWindow, CaptureSession } = require('../../audio/capture');
const { attachCaptureToConnection } = require('../../audio/pipeline');

module.exports = {
  data: new SlashCommandBuilder()
    .setName('source')
    .setDescription('Select the application to stream audio from')
    .addStringOption(opt =>
      opt.setName('app')
        .setDescription('Process name or PID (e.g. chrome.exe or 1234). Omit to click a window.')
        .setRequired(false)
    ),

  async execute(interaction) {
	    console.log("[source] EXECUTE FIRED");
	 await interaction.deferReply({ flags: 64 }); // 64 = ephemeral

    const input  = interaction.options.getString('app')?.trim();
    const joined = state.connection != null;
    console.log('[source] joined =', joined, 'current pid =', state.targetPid);

    // Unified hot-swap / pre-join selection
    const switchTo = async (match, { skipSanityTest = false } = {}) => {
      console.log('[source] switchTo called. match.pid =', match.pid);

      if (!skipSanityTest) {
        const test = new CaptureSession();
        const testErr = await new Promise(resolve => {
          let captureError = null;
          test.on('error', e => { captureError = e; });
          test.on('status', msg => {
            if (msg.includes('Capture started')) test.stop();
          });
          test.on('close', () => resolve(captureError));
          try {
            test.start(match.pid);
          } catch (err) {
            resolve(err);
          }
          setTimeout(() => test.stop(), 3000);
        });

        if (testErr) {
          await interaction.editReply(
            `Cannot capture "${match.name}" (PID ${match.pid}): ${testErr.message}`
          );
          return;
        }
      }

      let reply = `Audio source set to **${match.title || match.name}** (PID ${match.pid}).`;

      if (joined) {
        console.log('[source] HOTSWAP START');

        state.player?.stop();

        if (state.capture) {
          const old = state.capture;
          old.stop();
          await new Promise(resolve => old.once('close', resolve));
        }

        // Give WASAPI time to release the device handle after the old session exits
        await new Promise(r => setTimeout(r, 100));

        state.targetPid  = match.pid;
        state.targetName = match.title || match.name;

        const newSession = new CaptureSession();
        newSession.on('status', msg => console.log('[capture swap]', msg));

        // Wait for WASAPI to confirm capture is live before wiring into voice.
        // WASAPI errors arrive asynchronously via the 'error' event, not as thrown
        // exceptions from start(), so the old sync try/catch retry never actually
        // caught them — we'd silently wire a dead stream into the pipeline.
        let newStream;
        try {
          newStream = await new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
              newSession.stop();
              reject(new Error('Capture start timed out after 5 s'));
            }, 5000);

            let settled = false;
            const settle = (fn, val) => {
              if (settled) return;
              settled = true;
              clearTimeout(timer);
              fn(val);
            };

            newSession.on('status', msg => {
              if (msg.includes('Capture started')) settle(resolve, newSession.stream);
            });
            newSession.once('error', err => settle(reject, err));
            newSession.start(match.pid);
          });
        } catch (err) {
          console.error('[capture swap] FAILED:', err.message);
          return interaction.editReply(`Audio swap failed: ${err.message}`);
        }

        // Startup confirmed — attach ongoing error handler
        newSession.on('error', err => {
          console.error('[capture swap]', err.message);
          interaction.followUp({
            content: `Audio swap failed: ${err.message}`,
            flags: MessageFlags.Ephemeral,
          }).catch(() => {});
        });

        const newPlayer = attachCaptureToConnection(state.connection, newStream);
        state.capture = newSession;
        state.player  = newPlayer;

        reply += ' Stream hot-swapped.';
      } else {
        // Not joined yet → just remember the target
        state.targetPid  = match.pid;
        state.targetName = match.title || match.name;
        reply += ' Use `/join` to start streaming.';
      }

      await interaction.editReply(reply);
    };

    // CLICK-TO-PICK
    if (!input) {
      await interaction.editReply(
        'Click on the application window on the host machine within 30 seconds…'
      );

      let match;
      try {
        match = await Promise.race([
          pickWindow(),
          new Promise((_, reject) =>
            setTimeout(() => reject(new Error('Timed out — no window clicked within 30 s')), 30000)
          ),
        ]);
      } catch (err) {
        return interaction.editReply(`Window pick failed: ${err.message}`);
      }

      await switchTo(match, { skipSanityTest: true });
      return;
    }

    // TYPED /source <app>
    let processes;
    try {
      processes = await listProcesses();
    } catch (err) {
      return interaction.editReply(`Could not list processes: ${err.message}`);
    }

    let match;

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

    await switchTo(match);
  },
};
