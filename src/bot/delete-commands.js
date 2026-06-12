const { REST, Routes } = require('discord.js');
const { getToken, loadConfig } = require('../config/config');

(async () => {
  const token = getToken();
  const cfg = loadConfig();
  const rest = new REST({ version: '10' }).setToken(token);

  console.log("Deleting ALL guild commands…");

  await rest.put(
    Routes.applicationGuildCommands(cfg.applicationId, cfg.guildId),
    { body: [] }
  );

  console.log("Done. All guild commands removed.");
})();
