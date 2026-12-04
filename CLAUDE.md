# Discord App Audio Bot

Streams audio from **one specific running Windows application** (Spotify, a game, a browser tab) into a Discord voice channel using the **WASAPI Process Loopback API** — no virtual audio cable. Node.js bot + a small C# .NET Framework 4.8 native helper (`AudioCapture.exe`, ~45 KB). Ships as a single-file exe (`npm run build:exe`) for end users. Windows 10 build 20348+ / Windows 11 only (`"os": ["win32"]`).

## Commands

```
npm install              # install deps (all have prebuilt win-x64 binaries; no C++ compiler)
npm start                # start the bot + open its app window (first run = setup in the window)
npm start -- --no-window # same, without opening a window (also NO_UI_WINDOW=1)
npm run setup            # terminal wizard alternative: token, server, channel, app, capture test
npm run deploy-commands  # (re)register slash commands (also automatic on start when definitions change)
npm test                 # node:test suite in test/ (pipeline, dynamics, prefs, session; no Discord needed)
npm run build:exe        # dist\DiscordAppAudioBot.exe (Node SEA) + THIRD_PARTY_LICENSES.txt
```

`start.bat` relaunches itself minimized and runs `npm start`. `install.bat` (double-click, accept admin) checks Windows build, installs Node LTS via winget, runs `npm install`, and verifies the native helper.

## Native helper

The repo ships **source only** for the helper (`native/bin/*.exe` is gitignored). Build: `dotnet build native\AudioCapture\AudioCapture.csproj -c Release -o native\bin` (any .NET SDK 8+, no Visual Studio; deterministic). Targets **net48** — was self-contained .NET 8 (35 MB); don't go back. On .NET Framework the ActivateAudioInterfaceAsync completion handler must implement `IAgileObject` (else 0x8000000E); stdio is forced to UTF-8; JSON via `Json.cs`. Subcommands: `list-processes | capture | pick-window | window-title | session-volume | dpapi | icons | tray` (see BUILD.md). Never add WinForms/WPF — the tray is raw Win32. `native.zip` is a stale packaged copy of older native sources.

## Architecture

```
src/
  index.js              entry point: single-instance check → UI server → bot (or setup mode)
  core/session.js       AudioSessionService — SINGLE owner of the streaming session
                        (join/leave/hot-swap/disconnect cleanup, serialized via a
                        promise queue; commands and web UI are thin adapters).
                        Source exit ("Target process exited") → status 'waiting':
                        stays in the channel, polls for the same exe (targetExe)
                        and re-attaches; leaves after 10 min. chooseCandidate()
                        picks among same-named PIDs (audio > windowed > sole).
  bot/
    client.js           discord.js client + shared state (session.js is the only writer)
    runtime.js          client lifecycle: start / stop / restart, phase for the UI,
                        auto-resolves the saved source on login
    events.js           ready + interactionCreate wiring + command authorization
    deploy-commands.js / delete-commands.js / delete-global-commands.js
    commands/           join.js  leave.js  source.js (autocomplete)  status.js  volume.js
  audio/
    capture.js          manages the AudioCapture.exe child process (awaitable stop())
    pipeline.js         PCM stream -> bounded live buffer -> @discordjs/voice AudioResource;
                        also owns the `mixer` (gain + peak meter, applied in the
                        buffer's drain — never add a separate Transform stage, it
                        would buffer outside the 400 ms drop-oldest cap)
  config/config.js      DPAPI token encryption + config CRUD (secret via stdin, never argv);
                        DAAB_CONFIG_DIR overrides the config dir (testing setup mode)
  config/discord-api.js REST helpers (validate token, guilds/channels, deploy commands)
  wizard/wizard.js      interactive setup wizard
  ui/                   the app window: server.js (Express + WS, 1 s status, 15 Hz levels),
                        actions.js, icons.js (PowerShell icon extraction, cached),
                        launcher.js (Edge --app window + ui.lock single instance),
                        tray.js (helper `tray`), autostart.js (HKCU Run → start-hidden.vbs),
                        public/index.html (vanilla JS; setup / desk / settings)
  audio/volume.js       stream volume, mute (not persisted), limiter/autoLevel options
  audio/dynamics.js     auto-level (−18 dBFS RMS target, ±12 dB, gated) → volume → peak
                        limiter (−1 dBFS ceiling, stereo-linked, zero latency)
  audio/local-quiet.js  "Silent on this PC": capture --local-volume 0.0001 ducks the app in
                        the mixer and the helper applies ×10000 gain in float (lossless).
                        Original level kept in config.localDuck, repaired at startup.
  bot/presence.js       "Listening to" from helper window-title, polled 10 s, sent on change
  bot/follow.js         follow-me (config.followUserId, /follow or Settings) + leave-when-empty
                        (config.autoLeave, 60 s). Reacts only to voiceStateUpdate transitions,
                        so a manual Stop sticks until the person moves; sync() catches up after
                        startup / source pick (idle only) or /follow (move: true). Pure
                        followAction() + createFollower() with injectable timers for tests.
  ui/prefs.js           limiter/autoLevel/hotkey/minimizeToTray/nowPlaying/quietLocally
                        (GET/POST /api/prefs, applied live)
  ui/hotkey.js          "Ctrl+Alt+M" ↔ RegisterHotKey mods/vk (registered in the tray helper)
  paths.js              ROOT = DAAB_ROOT (unpacked exe) or the source tree
scripts/make-icon.js    renders assets/icon.ico (16–256, pixel-snapped) — committed; the helper
                        embeds it (ApplicationIcon, group 32512) and the tray loads it from there
scripts/build-exe.js    resedit: icon + version info onto a node.exe copy, then
                        esbuild bundle (native addons shimmed to native/node/*.node) +
                        brotli archive → Node SEA via postject, GUI subsystem patch
```

**Audio path:** WASAPI process loopback (s16le, 48kHz, stereo) → stdout pipe → Node `Readable` → bounded live buffer (60ms pre-fill, 400ms drop-oldest cap, gain + meter on drain) → `@discordjs/voice` `StreamType.Raw` → Opus encoder → Discord UDP voice. ~100–150ms app-to-ear latency; stalls drop oldest audio instead of adding permanent delay. Set `DEBUG_AUDIO=1` for pipeline diagnostics.

## Slash commands

`/source <app>` (pick app by name or PID; re-run after the app restarts to get its new PID) · `/join [channel]` · `/leave` · `/status`.

## Config & secrets

- Config: `%APPDATA%\DiscordAppAudioBot\config.json` (+ `ui.lock` = running instance's pid/url, removed on exit; a second launch only trusts it if that instance answers its API). Keys: token, applicationId, guildId, defaultVoiceChannelId, targetProcessName (remembered when picked in the UI), volume (0–200), ownerIds, commandsHash (last registered command definitions), limiter, autoLevel, hotkey, minimizeToTray, nowPlaying, quietLocally, localDuck ({exe: level} while an app is ducked).
- Bot token is encrypted with **Windows DPAPI**, tied to the Windows user account that ran `setup` — switching accounts requires re-running `npm run setup`. The secret travels to the helper over **stdin**, never argv.
- Discord setup: OAuth2 scopes `bot` + `applications.commands` with **Connect** + **Speak**. No privileged intents.
- Commands require **Administrator** by default; an optional `ownerIds` array in config.json restricts them to specific user IDs.
- The app window (`127.0.0.1:3000`, override with `UI_PORT`) requires the per-launch `?key=` URL (launcher passes it to Edge; also printed). Host/Origin are validated against localhost. During setup/token change the entered token stays server-side (`pendingToken`) and is never sent back to the browser.
- Settings that change the token or `ownerIds` restart the client (events.js reads ownerIds at registration), which stops any stream.

## Gotchas

- **Never mute the source in the Windows mixer** to stop the host hearing it twice: process loopback captures after the mixer mute, so the stream goes silent. That's why "Silent on this PC" ducks to −80 dB and compensates. Windows persists per-app mixer levels, so a duck must always be restored.
- **The bundle can silently miss modules loaded by computed `require(name)`** (invisible to esbuild). prism-media's encoder loader did this, so v2.0.0–v2.2.0 exes could not encode audio at all; build-exe.js now replaces `prism-media/src/util/loader.js` with literal requires. The build runs `<exe> --self-test` (src/selftest.js: real Opus encode, bitrate CTL, DAVE, AES-GCM, helper, window files) and deletes the exe on failure; sea-main.js skips the relaunch and old-build cleanup for it. Add a check there for any new runtime-loaded dependency. (@discordjs/voice's `import(sodium)` also fails in the exe; harmless, AES-256-GCM is used.)
- `npm run build:exe` prints postject's "Relocation corrupted: BlockSize is out of bound" — harmless (resedit's .rsrc/.reloc layout confuses LIEF; reloc table verified identical to node.exe's). Not an error.
- Minimise-to-tray finds the window by exact title: `WINDOW_TITLE` in ui/prefs.js must equal `<title>` in public/index.html.
- The exe contains no personal data; scan `dist/` and the unpacked app (`%LOCALAPPDATA%\DiscordAppAudioBot\app\<hash>`) before publishing a release.
- **PID changes when the target app restarts** — handled while streaming (the session waits and re-attaches). When not streaming, pick the app again.
- Audio: native `@discordjs/opus` 0.11 (0.10 had no Node 24 prebuild, so it silently fell back to opusscript), bitrate 128–510 kbps (config.bitrateKbps, Settings → Sound; default 128). prism-media's setBitrate clamps to 128, so pipeline.tuneEncoder() calls the native encoder's applyEncoderCTL directly (BITRATE + SIGNAL_MUSIC) and re-applies live. The "kbps sent" meter wraps the encoder's push() (a 'data' listener would steal packets) and divides by packets × 20 ms, not wall time. test/bitrate.test.js proves it on the real encoder (128 → 128, 384 → 384). Unknown: whether Discord forwards bot audio above the channel bitrate untouched. Encryption uses native AES-GCM/sodium-native — libsodium-wrappers was removed.
- Testing setup mode: `DAAB_CONFIG_DIR=<empty dir> node src/index.js --no-window`. Testing autostart: `DAAB_RUN_VALUE=<test name>` so the real Run entry is never touched.
- Non-48 kHz mix formats (e.g. 44100 Hz) are resampled automatically by the helper — no Windows sound-settings change needed.
- `ActivateAudioInterface failed: 0x88890004` = the target process has no active audio session; make it play a sound first.
- PowerShell execution policy can block npm: `Set-ExecutionPolicy -Scope CurrentUser RemoteSigned`.
