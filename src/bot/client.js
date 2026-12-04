'use strict';

const { Client, GatewayIntentBits, Partials } = require('discord.js');

// Shared state accessible across command modules
const state = {
  connection: null,    // VoiceConnection | null
  player:     null,    // AudioPlayer | null
  capture:    null,    // CaptureSession | null
  targetPid:  null,    // number | null
  targetName: null,    // string | null — display name
  targetExe:  null,    // string | null — process name (no .exe), used to re-attach
};

function createClient() {
  return new Client({
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildVoiceStates,
    ],
    partials: [Partials.Channel],
  });
}

module.exports = { createClient, state };
