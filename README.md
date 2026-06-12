# Discord App Audio Bot

Streams audio from **one specific running application** (e.g. Spotify, a game, a browser tab) into a Discord voice channel. Uses the Windows WASAPI Process Loopback API — no virtual audio cable required.

---

## Requirements

| What | Where / version |
|---|---|
| Windows 10 (build 20348+) or Windows 11 | Settings → System → About → OS Build |
| Node.js 18 or later | installed automatically by `install.bat` |
| `AudioCapture.exe` (prebuilt) | `native/bin/` — see below |

> **Build 20348** is Windows Server 2022 / the 21H2 update. Earlier Windows 10 builds do **not** have the process loopback API. Run `winver` to check.

---

## 0. Install dependencies (one-time)

**Double-click `install.bat`** in the project folder and click *Yes* when asked for admin rights.

What it does:
1. Checks your Windows build
2. Installs Node.js LTS via `winget` if not already present
3. Runs `npm install` — downloads all packages (listed in `package.json`) into `node_modules/`
4. Tells you if `AudioCapture.exe` is missing

You can also run it manually in an admin PowerShell:
```powershell
Set-ExecutionPolicy Bypass -Scope Process
.\install.ps1
```

---

## 1. Create a Discord bot

1. Go to <https://discord.com/developers/applications> and click **New Application**.
2. Name it (e.g. *App Audio Bot*), then open the **Bot** tab.
3. Click **Reset Token** and copy the token somewhere safe.
4. Under **OAuth2 → URL Generator**, select scopes `bot` + `applications.commands` and permissions **Connect** + **Speak**. Copy the generated invite URL and open it to add the bot to your server.

> No privileged gateway intents are needed — leave *Server Members* and *Message Content* off.

---

## 2. Get the native helper

The repo ships source only. Either:

**A) Download prebuilt** — grab `AudioCapture.exe` from the [GitHub Releases](../../releases) page and place it at `native/bin/AudioCapture.exe`.

**B) Build it yourself** — see [BUILD.md](BUILD.md). Requires .NET 8 SDK (~5 min).

---

## 3. Install Node dependencies

```
npm install
```

All npm packages have prebuilt Windows x64 binaries — no C++ compiler needed.

---

## 4. Run the setup wizard

```
npm run setup
```

The wizard walks you through:

1. Verifying the native helper
2. Entering your bot token (stored encrypted with Windows DPAPI)
3. Picking a server and default voice channel
4. Picking the target application
5. A 3-second audio capture test
6. Auto-registering slash commands

Config is saved to `%APPDATA%\DiscordAppAudioBot\config.json`.

---

## 5. Start the bot

```
npm start
```

---

## Slash commands

| Command | Description |
|---|---|
| `/source <app>` | Pick the app to stream (name or PID). Re-run this after restarting the target app to pick up its new PID. |
| `/join [channel]` | Join a voice channel and start streaming. Omit channel to use the default. |
| `/leave` | Stop streaming and leave the channel. |
| `/status` | Show current state (connected channel, source process, player status). |

### Who can use the commands

This bot streams audio from apps on the **host machine**, so commands are locked down:

- All commands default to members with the **Administrator** permission (changeable per-server under *Server Settings → Integrations*).
- For stricter control, add an allowlist to `%APPDATA%\DiscordAppAudioBot\config.json`:
  ```json
  "ownerIds": ["123456789012345678"]
  ```
  When `ownerIds` is set, **only** those Discord user IDs can run commands — even server admins are refused.

---

## Web UI

`npm start` also serves a local control panel (join/leave, source picker, live log mirror). It binds to `127.0.0.1` only and requires a per-launch access key — open it via the exact URL printed at startup:

```
[ui] Web UI → http://localhost:3000/?key=…
```

Set `UI_PORT` to change the port. If the port is busy the bot keeps running without the UI.

---

## Troubleshooting

**"npm cannot be loaded / running scripts is disabled"** — PowerShell's execution policy is blocking npm. Run this once in PowerShell, then retry:
```
Set-ExecutionPolicy -Scope CurrentUser -ExecutionPolicy RemoteSigned
```
`install.bat` / `install.ps1` sets this automatically, so if you used those you shouldn't hit this.

**"No process with PID X found"** — The app was closed and reopened (new PID). Use `/source chrome.exe` to re-select it.

**Windows output not set to 48000 Hz?** — Not a problem: non-48 kHz mix formats (e.g. 44100 Hz) are detected and resampled automatically by the native helper.

**"Could not connect to the voice channel"** — Ensure the bot has **Connect** and **Speak** permissions in that channel.

**No audio / silence** — Check:
1. The target app is actually playing audio (not muted, not paused).
2. The bot is in the voice channel (`/status`).
3. Use `/source` to re-select the app after restarting it.

**"AudioCapture.exe not found"** — Place the prebuilt binary at `native/bin/AudioCapture.exe` (see step 2).

**"ActivateAudioInterface failed: 0x88890004"** (AUDCLNT_E_DEVICE_NOT_AVAILABLE) — The process does not have an active audio session. Make it play a sound first.

**Bot token rejected on next start** — The DPAPI-encrypted token is tied to the Windows user account that ran setup. If you change accounts, re-run `npm run setup`.

---

## Architecture

```
src/
  index.js          — entry point, startup / graceful shutdown
  core/
    session.js      — AudioSessionService: single owner of the streaming session
  bot/
    client.js       — Discord.js client, shared state
    events.js       — ready + interactionCreate wiring, command authorization
    deploy-commands.js
    commands/
      join.js  leave.js  source.js  status.js   (thin adapters over core/session)
  audio/
    capture.js      — manages AudioCapture.exe child process
    pipeline.js     — PCM stream → live buffer → Discord AudioResource
  config/
    config.js       — DPAPI token encryption, config CRUD
  ui/
    server.js       — local web UI (Express + WebSocket, token-gated)
    actions.js      — web UI adapters over core/session
  wizard/
    wizard.js       — interactive setup wizard

native/
  AudioCapture/     — C# .NET 8 project
    Program.cs           list-processes | capture | dpapi subcommands
    ProcessLoopback.cs   WASAPI ActivateAudioInterfaceAsync COM interop
    ComInterop.cs        COM interface declarations + P/Invoke
  bin/
    AudioCapture.exe  — prebuilt single-file self-contained binary
```

**Audio path:** WASAPI process loopback (s16le, 48 kHz, stereo) → stdout pipe → Node.js `Readable` → `@discordjs/voice` `StreamType.Raw` → Opus encoder → Discord UDP voice.

**Expected latency:** ~100–150 ms app-to-ear (60 ms jitter pre-buffer + Opus 20 ms frame + Discord forwarding + client-side buffering). Buffered audio is hard-capped at 400 ms — if the pipeline ever stalls, the oldest audio is dropped so latency can never ratchet up permanently.
