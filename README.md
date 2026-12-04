<img src="assets/icon-256.png" width="88" alt="" align="right">

# Discord App Audio Bot

Streams audio from **one specific running application** (Spotify, a game, a browser tab) into a Discord voice channel, through your own bot. It uses the Windows WASAPI process-loopback API, so you don't need a virtual audio cable and nothing else on your PC leaks into the stream.

- **Pick any app** from a list with icons, or click its window. If the app restarts, the bot picks it back up.
- **No clipping:** a built-in limiter keeps loud peaks under −1 dBFS. Optional **auto-level** evens out quiet and loud sources.
- **Silent on this PC:** the app goes quiet on your speakers while it streams, so you don't hear it twice. You don't have to switch output devices.
- **Follow me:** `/follow` and the bot goes live in whatever voice channel you join, moves with you and leaves when you do. It can also leave on its own once everyone else has gone.
- **Global mute hotkey** (Ctrl+Alt+M by default) that works from any app, even while a game has focus.
- **"Listening to …"** on the bot's Discord profile, taken from the app's window title (for example the song playing in a browser tab).
- **Lives in the notification area:** minimising can hide the window to the tray, and it can start quietly at sign-in.
- **Low latency:** about 100–150 ms from the app to listeners' ears, with a hard 400 ms cap so delay never builds up.

Windows 10 build 20348+ or Windows 11 only.

---

## Quick start (single exe)

1. Download **`DiscordAppAudioBot.exe`** from the [Releases](../../releases) page. Nothing to install.
2. Run it. Windows SmartScreen may warn because the exe is unsigned: *More info → Run anyway*.
3. The setup window asks for your bot token (see [Create a Discord bot](#create-a-discord-bot)), a server, a voice channel and the app to stream.

Your token is encrypted with Windows DPAPI for your Windows account and stored in `%APPDATA%\DiscordAppAudioBot`. The exe contains nobody's settings.

---

## Create a Discord bot

1. Go to <https://discord.com/developers/applications> and click **New Application**.
2. Name it (e.g. *App Audio Bot*), then open the **Bot** tab.
3. Click **Reset Token** and copy the token somewhere safe.
4. Under **OAuth2 → URL Generator**, select scopes `bot` + `applications.commands` and permissions **Connect** + **Speak**. Open the generated URL to add the bot to your server. (The setup window also shows this invite link.)

No privileged gateway intents are needed; leave *Server Members* and *Message Content* off.

---

## Running from source

| What | Version |
|---|---|
| Windows 10 (build 20348+) or Windows 11 | run `winver` to check |
| Node.js 18 or later | `install.bat` installs it via winget |
| `native/bin/AudioCapture.exe` | from Releases, or build it (below) |

1. **Double-click `install.bat`** (accept the admin prompt). It checks your Windows build, installs Node.js LTS if needed, runs `npm install` and checks for the helper. Or run `npm install` yourself; every package has prebuilt Windows x64 binaries, so no C++ compiler is needed.
2. **Get the native helper.** Either download `AudioCapture.exe` from [Releases](../../releases) into `native/bin/`, or build it with the .NET SDK (a few seconds, no Visual Studio needed):
   ```
   dotnet build native\AudioCapture\AudioCapture.csproj -c Release -o native\bin
   ```
   See [BUILD.md](BUILD.md) for details and for building the single exe.
3. **Start it:** double-click `start.bat` or run `npm start`. The first run opens setup in the app window. `npm run setup` runs the older terminal wizard instead.

---

## The app window

- **Source → Streaming to:** the app being streamed (with its current window title) patched through to the voice channel and who's listening. *Change app* lists apps with a window, with background processes one click away, or lets you click any window. *Change channel* lists every voice channel in every server the bot is in; switching while live moves the stream.
- **Meter:** live stereo peaks of what Discord receives, with the −1 dB ceiling marked. A violet bar shows how much the limiter is turning down.
- **Mute** (or the hotkey) silences the stream without leaving the channel. **Stream volume** goes from 0 to 200%; double-click the slider to reset it to 100%.
- **Prevent clipping:** the limiter (on by default). **Auto-level:** slowly steers the loudness toward a steady level (−18 dBFS RMS, ±12 dB), ignoring silence. Both readouts show what they are doing right now.
- **Silent on this PC:** see below.
- **Go live / Stop streaming**, plus time on air, buffer depth and how much audio was skipped to stay live.
- **Settings:** stream bitrate (see below), mute hotkey (click the box and press a combination; Backspace removes it), minimise to the notification area, the "Listening to" status, start at sign-in, default server and channel, who to follow into voice and whether to leave an empty channel, who may use slash commands, replace the token, re-register commands.

### Stream bitrate

The app's audio is usually already compressed (Spotify, YouTube) and gets compressed again into Opus for Discord, so a higher bitrate for that second step keeps more detail. Settings → *Stream bitrate* goes from 128 kbps (the default) up to 510 kbps, Opus' maximum. It applies to a running stream immediately, so you can flip between settings during one song and listen. The **kbps sent** figure under the stream shows what the encoder actually produces; it dips below the setting on quiet passages, which is normal.

Whether Discord passes rates above your channel's bitrate setting through to listeners unchanged isn't documented. Compare by ear, and keep the lowest setting where you can't hear a difference.

### Follow me

Run `/follow` in Discord (or pick someone who's in voice under Settings → *Follow someone into voice*). From then on:

- When that person joins a voice channel, the bot goes live there. When they switch channels, it moves with them.
- When they leave voice, the bot leaves too, 15 seconds later, so a quick reconnect doesn't drop the stream.
- If you press *Stop streaming* while they're still in voice, the bot stays out until they change channel again.
- An app to stream has to be picked first. `/follow mode:off` stops following.

**Leave when everyone else has left** (on by default, also without follow): one minute after the last listener leaves the bot's channel, it stops and leaves. If someone comes back within that minute, it stays.
- **Activity:** the bot's log, at the bottom.
- **Tray icon:** closing the window leaves the bot running (a red dot shows when it's live). Click the icon to reopen; right-click for *Mute stream* and *Quit bot*. Starting the bot again while it runs just brings its window back.

### Silent on this PC

Process loopback captures what the app sends *after* the Windows volume mixer, so muting the app in the mixer would silence Discord too. Instead, while streaming, the bot turns the app down to −80 dB in the mixer, and the helper multiplies the captured audio back up by the same amount in 32-bit float before converting it. Listeners get the same level and quality. When streaming stops, the app's own mixer level is put back. If the bot is killed hard, it repairs the level on the next start.

Turn it off if you want to hear the app yourself while streaming.

---

## Slash commands

| Command | Description |
|---|---|
| `/source <app>` | Pick the app to stream. Start typing for suggestions (apps playing sound first, marked 🔊). Omit the argument to click a window on the host. |
| `/join [channel]` | Join a voice channel and start streaming. Omit the channel to use the default. |
| `/leave` | Stop streaming and leave the channel. |
| `/follow [mode]` | Make the bot follow you into voice channels (`mode:off` stops). See [Follow me](#follow-me). |
| `/volume [percent]` | Show or set the stream volume (0–200, same as the slider). |
| `/status` | Show the current state (channel, source, player). |

### Who can use the commands

The bot streams audio from apps on the **host machine**, so commands are locked down:

- All commands default to members with the **Administrator** permission (changeable per server under *Server Settings → Integrations*).
- For stricter control, list user IDs in Settings → *Who can use the slash commands*, or add them to `%APPDATA%\DiscordAppAudioBot\config.json`:
  ```json
  "ownerIds": ["123456789012345678"]
  ```
  Then **only** those users can run commands, even server admins are refused.

---

## Security of the app window

The window's server binds to `127.0.0.1` only and requires a per-launch access key in its URL. Host and Origin headers are checked, so other web pages can't drive it. Set `UI_PORT` to change the port (default 3000).

---

## Tests

```
npm test
```

Node's built-in test runner, no extra dependencies: the live buffer (pre-buffer, frame alignment, drop-oldest cap), gain, limiter and auto-level, meter, preferences, follow-me and leave-when-empty, the session's wait-and-re-attach logic and its cleanup when a join fails halfway, and the stream bitrate on the real Opus encoder. The exe build also runs a self-test on the finished exe (see BUILD.md).

---

## Troubleshooting

**"npm cannot be loaded / running scripts is disabled":** PowerShell's execution policy is blocking npm. Run once: `Set-ExecutionPolicy -Scope CurrentUser -ExecutionPolicy RemoteSigned`.

**No audio / silence:** make sure the app is actually playing (not paused or muted inside the app), the bot is in the channel (`/status`), and the stream isn't muted (the lamp in the window says *Muted*).

**"ActivateAudioInterface failed: 0x88890004":** the app has no active audio session yet. Make it play a sound first.

**The mute hotkey doesn't work:** another program already uses that combination. Settings shows a warning; pick another one.

**An app stayed very quiet after a crash:** start the bot again (it restores the level), or raise the app in Windows' volume mixer.

**"Could not connect to the voice channel":** give the bot **Connect** and **Speak** in that channel.

**Token rejected after switching Windows accounts:** the DPAPI-encrypted token only works for the account that saved it. Enter it again in Settings.

**Logs (exe version):** `%LOCALAPPDATA%\DiscordAppAudioBot\bot.log`.

---

## Architecture

```
src/
  index.js            entry point: single instance → window server → bot (or setup mode)
  paths.js            where the helper and window files are (source tree or unpacked exe)
  core/session.js     AudioSessionService: the single owner of the streaming session
  bot/
    client.js         discord.js client, shared state
    runtime.js        client lifecycle (start after setup, restart on token change)
    events.js         ready + interactionCreate wiring, command authorization
    presence.js       "Listening to …" from the source's window title
    follow.js         follow-me and leave-when-empty (voiceStateUpdate)
    commands/         follow  join  leave  source  status  volume (thin adapters)
  audio/
    capture.js        the AudioCapture.exe child process
    pipeline.js       PCM → bounded live buffer (dynamics + meter on drain) → AudioResource
    dynamics.js       auto-level + peak limiter
    volume.js         stream volume, mute and dynamics options (persisted)
    local-quiet.js    "Silent on this PC": mixer duck bookkeeping and crash recovery
  config/             DPAPI token encryption, config CRUD, Discord REST helpers
  ui/                 window server (Express + WebSocket), actions, prefs, hotkey parsing,
                      tray, launcher, autostart, public/index.html (vanilla JS)
  wizard/             terminal setup wizard

native/AudioCapture/  C# helper for .NET Framework 4.8 (see BUILD.md)
scripts/              build-exe.js + sea-main.js: the single-file exe; make-icon.js: assets/icon.ico
```

**Audio path:** WASAPI process loopback (float → s16le, 48 kHz stereo) → stdout pipe → Node `Readable` → live buffer (60 ms pre-fill, 400 ms drop-oldest cap; auto-level → volume → limiter → meter on drain) → `@discordjs/voice` raw stream → Opus (128–510 kbps, music mode) → Discord.

---

## License

MIT. See [LICENSE](LICENSE). The single exe bundles third-party packages; their licenses are in `THIRD_PARTY_LICENSES.txt` next to the release.
