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
  bot/
    client.js           discord.js client + shared state
    events.js           ready + interactionCreate wiring
    deploy-commands.js / delete-commands.js / delete-global-commands.js
    commands/           join.js  leave.js  source.js  status.js
  audio/
    capture.js          manages the AudioCapture.exe child process
    pipeline.js         PCM stream -> @discordjs/voice AudioResource
  config/config.js      DPAPI token encryption + config CRUD
  wizard/wizard.js      interactive setup wizard
  ui/                   server.js + actions.js + public/index.html (local web UI)
```

**Audio path:** WASAPI process loopback (s16le, 48kHz, stereo) → stdout pipe → Node `Readable` → `@discordjs/voice` `StreamType.Raw` → Opus encoder → Discord UDP voice. ~15–40ms app-to-channel latency.

## Slash commands

`/source <app>` (pick app by name or PID; re-run after the app restarts to get its new PID) · `/join [channel]` · `/leave` · `/status`.

## Config & secrets

- Config: `%APPDATA%\DiscordAppAudioBot\config.json`.
- Bot token is encrypted with **Windows DPAPI**, tied to the Windows user account that ran `setup` — switching accounts requires re-running `npm run setup`.
- Discord setup: enable **Server Members Intent**; OAuth2 scopes `bot` + `applications.commands` with **Connect** + **Speak**.

## Gotchas

- **PID changes when the target app restarts** → "No process with PID X found". Re-run `/source chrome.exe`.
- Windows output **must be 48000 Hz** — a 44100 Hz mix format errors out (Sound settings → Output device → Advanced → 48000 Hz).
- `ActivateAudioInterface failed: 0x88890004` = the target process has no active audio session; make it play a sound first.
- PowerShell execution policy can block npm: `Set-ExecutionPolicy -Scope CurrentUser RemoteSigned`.
