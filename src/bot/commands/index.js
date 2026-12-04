'use strict';

// Every slash command, listed statically (the single-file build bundles the
// code, so commands can't be discovered by reading this folder at runtime).
// Keep alphabetical: the order feeds commandsHash, which decides re-deploys.
module.exports = [
  require('./follow'),
  require('./join'),
  require('./leave'),
  require('./source'),
  require('./status'),
  require('./volume'),
];
