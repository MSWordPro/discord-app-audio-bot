const { REST, Routes } = require('discord.js');
const { getToken, loadConfig } = require('../config/config');

(async () => {
  const token = getToken();
  const cfg = loadConfig();
  const rest = new REST({ version: '10' }).setToken(token);

  console.log("Deleting ALL GLOBAL commands…");

  await rest.put(
    Routes.applicationCommands(cfg.applicationId),
    { body: [] }
  );

  console.log("Done. All GLOBAL commands removed.");
})();
