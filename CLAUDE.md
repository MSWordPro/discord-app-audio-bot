# Discord App Audio Bot

Streams audio from **one specific running Windows application** (Spotify, a game, a browser tab) into a Discord voice channel using the **WASAPI Process Loopback API** — no virtual audio cable. Node.js bot + a prebuilt C# .NET 8 native helper (`AudioCapture.exe`). Windows 10 build 20348+ / Windows 11 only (`"os": ["win32"]`).

## Commands

```
npm install              # install deps (all have prebuilt win-x64 binaries; no C++ compiler)
npm run setup            # interactive wizard: token, server, channel, app, capture test, register cmds
npm start                # start the bot (node src/index.js)
npm run deploy-commands  # (re)register slash commands
```

`install.bat` (double-click, accept admin) checks Windows build, installs Node LTS via winget, runs `npm install`, and verifies the native helper.

## Native helper

The repo ships **source only** for the helper. `AudioCapture.exe` must be at `native/bin/AudioCapture.exe` — either download from GitHub Releases or build per `BUILD.md` (.NET 8 SDK). Subcommands: `list-processes | capture | dpapi`. `native.zip` is a packaged copy of the native sources.

## Architecture

```
src/
  index.js              entry point, startup / graceful shutdown
  core/session.js       AudioSessionService — SINGLE owner of the streaming session
                        (join/leave/hot-swap/disconnect cleanup, serialized via a
                        promise queue; commands and web UI are thin adapters)
  bot/
    client.js           discord.js client + shared state (session.js is the only writer)
    events.js           ready + interactionCreate wiring + command authorization
    deploy-commands.js / delete-commands.js / delete-global-commands.js
    commands/           join.js  leave.js  source.js  status.js
  audio/
    capture.js          manages the AudioCapture.exe child process (awaitable stop())
    pipeline.js         PCM stream -> bounded live buffer -> @discordjs/voice AudioResource
  config/config.js      DPAPI token encryption + config CRUD (secret via stdin, never argv)
  wizard/wizard.js      interactive setup wizard
  ui/                   server.js + actions.js + public/index.html (local web UI)
```

**Audio path:** WASAPI process loopback (s16le, 48kHz, stereo) → stdout pipe → Node `Readable` → bounded live buffer (60ms pre-fill, 400ms drop-oldest cap) → `@discordjs/voice` `StreamType.Raw` → Opus encoder → Discord UDP voice. ~100–150ms app-to-ear latency; stalls drop oldest audio instead of adding permanent delay. Set `DEBUG_AUDIO=1` for pipeline diagnostics.

## Slash commands

`/source <app>` (pick app by name or PID; re-run after the app restarts to get its new PID) · `/join [channel]` · `/leave` · `/status`.

## Config & secrets

- Config: `%APPDATA%\DiscordAppAudioBot\config.json`.
- Bot token is encrypted with **Windows DPAPI**, tied to the Windows user account that ran `setup` — switching accounts requires re-running `npm run setup`. The secret travels to the helper over **stdin**, never argv.
- Discord setup: OAuth2 scopes `bot` + `applications.commands` with **Connect** + **Speak**. No privileged intents.
- Commands require **Administrator** by default; an optional `ownerIds` array in config.json restricts them to specific user IDs.
- The web UI (`127.0.0.1:3000`, override with `UI_PORT`) requires the per-launch `?key=` URL printed at startup; Host/Origin are validated against localhost.

## Gotchas

- **PID changes when the target app restarts** → "No process with PID X found". Re-run `/source chrome.exe`.
- Non-48 kHz mix formats (e.g. 44100 Hz) are resampled automatically by the helper — no Windows sound-settings change needed.
- `ActivateAudioInterface failed: 0x88890004` = the target process has no active audio session; make it play a sound first.
- PowerShell execution policy can block npm: `Set-ExecutionPolicy -Scope CurrentUser RemoteSigned`.
