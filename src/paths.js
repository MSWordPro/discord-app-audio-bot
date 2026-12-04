'use strict';

// Where the app's files live. From a checkout this is the repo root; the
// single-file exe sets DAAB_ROOT to the folder it unpacked into (the bundled
// code's __dirname no longer matches the source layout there).

const path = require('path');

const ROOT = process.env.DAAB_ROOT || path.resolve(__dirname, '..');

module.exports = {
  ROOT,
  HELPER: path.join(ROOT, 'native', 'bin', 'AudioCapture.exe'),
  PUBLIC_DIR: path.join(ROOT, 'src', 'ui', 'public'),
  START_HIDDEN_VBS: path.join(ROOT, 'start-hidden.vbs'),
};
