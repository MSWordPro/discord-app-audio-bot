# Building

Two things can be built: the native helper `AudioCapture.exe` (needed to run from source) and the single-file `DiscordAppAudioBot.exe` (for sharing). **End users need neither**: download `DiscordAppAudioBot.exe` from the Releases page.

---

## The native helper

`AudioCapture.exe` does the Windows-specific work: WASAPI process-loopback capture, DPAPI token encryption, app icons, the window picker, the volume mixer and the tray icon. It targets **.NET Framework 4.8**, which ships with every supported Windows 10/11 build, so it needs no bundled runtime and is about 45 KB.

### Prerequisites

- [.NET SDK](https://dotnet.microsoft.com/download) 8 or later (x64). Visual Studio is **not** needed: the `Microsoft.NETFramework.ReferenceAssemblies` package supplies the 4.8 reference assemblies.
- Windows 10 (build 20348+) or Windows 11

### Build command

From the project folder (the one containing `package.json`):

```
dotnet build native\AudioCapture\AudioCapture.csproj -c Release -o native\bin
```

This writes `native\bin\AudioCapture.exe` (plus a small `.exe.config`, which is optional).

### Verify the build

```
native\bin\AudioCapture.exe list-processes
```
Expected: a JSON array of running processes, e.g. `[{"pid":1234,"name":"explorer","title":"","path":null,"audio":false},...]`. `audio` is `true` for processes currently playing sound.

```
echo hello | native\bin\AudioCapture.exe dpapi encrypt
```
Expected: a base64 string such as `AQAAANCMnd8BFdERjHoAwE/Cl...`. Secrets travel over stdin, never argv.

### Subcommands

| Command | What it does |
|---|---|
| `list-processes` | JSON list of processes with window title, exe path and whether they play audio |
| `capture --pid <pid> [--exclude-tree] [--gain G] [--local-volume L] [--restore-volume R]` | Raw s16le 48 kHz stereo PCM on stdout; status lines on stderr. `--local-volume` turns the app down in the Windows mixer while capturing and multiplies the capture back up (see "Silent on this PC" in the README); the level is restored on exit |
| `pick-window` | Waits for a click on any window and prints its process |
| `window-title <pid>` | The process's main window title (used for the "Listening to" status) |
| `session-volume <exe> [level]` | Reads or sets an app's volume in the Windows mixer |
| `dpapi encrypt\|decrypt` | DPAPI for the bot token (stdin → stdout) |
| `icons` | Exe paths on stdin → base64 PNG icons |
| `tray` | Notification-area icon, global mute hotkey and minimise-to-tray. Prints `open`, `quit`, `mute` on stdout; reads `tip`, `live`, `muted`, `hotkey`, `window`, `minimize-to-tray`, `show` on stdin; exits on stdin EOF |

### Notes

- The helper embeds `assets/icon.ico` (`<ApplicationIcon>`); the tray loads it from there at the exact small-icon size and paints the red "live" dot on top.
- COM interop is declared by hand in `ComInterop.cs`. On .NET Framework the `ActivateAudioInterfaceAsync` completion handler **must** implement `IAgileObject`, or activation fails with `0x8000000E`.
- JSON is written by the small `Json.cs` helper (no System.Text.Json on .NET Framework).
- Don't add WinForms or WPF: icon drawing uses `System.Drawing` and the tray is plain Win32 (`Shell_NotifyIcon`) in `UiCommands.cs`.

---

## Single-file exe (for sharing)

```
npm install
npm run build:exe
```

Output: `dist\DiscordAppAudioBot.exe` and `dist\THIRD_PARTY_LICENSES.txt`. Build the helper first.

How it's made (`scripts/build-exe.js`, `scripts/sea-main.js`):

1. **esbuild** bundles `src/index.js` and its dependencies into one minified file. Native addons (`@discordjs/opus`, `sodium-native`, `@snazzah/davey`) are shimmed to load their `.node` files from the unpacked app folder; optional dependencies that aren't installed stay external.
2. The bundle, the window's `index.html`, the helper, the three `.node` addons and the license files are packed into one brotli archive (~1.5 MB).
3. A copy of `node.exe` gets the app's icon and version info (`resedit`), so Explorer and Task Manager show "Discord App Audio Bot" instead of Node.js.
4. The archive is embedded into it as a **Node single executable application** (postject), and the exe is patched to the Windows GUI subsystem so it shows no console.
5. The finished exe runs `--self-test` (`src/selftest.js`): it encodes real Opus packets with the native encoder, checks the bitrate CTL, DAVE, AES-GCM, the helper and the window files. If anything fails, the build deletes the exe and fails. You can run it yourself: `DiscordAppAudioBot.exe --self-test=report.json` (exit code 0 = ok).

Why the self-test exists: prism-media picks its Opus encoder with `require(name)` on a computed name, which esbuild can't see, so v2.0.0–v2.2.0 shipped without one. Those exes started, logged in and joined, but could not send a single packet. `build-exe.js` now replaces `prism-media/src/util/loader.js` with literal requires. Starting the window proves nothing about audio; the self-test does.

postject prints `Relocation corrupted: BlockSize is out of bound`. It's harmless: resedit shrinks the resource section and moves `.reloc` up, a layout postject's PE parser misreads; the relocation table itself is byte-identical to `node.exe`'s.

### The icon

`assets/icon.ico` is generated, not drawn by hand: `npm run build:icon` (`scripts/make-icon.js`) renders the app mark at 16–256 px from geometry, with the bars snapped to whole pixels and square-ended at 24 px and below so the small sizes stay sharp. It also writes `assets/icon-256.png` for the README. Both files are committed; re-run the script after changing the mark.

At launch it unpacks once per build to `%LOCALAPPDATA%\DiscordAppAudioBot\app\<hash>`, relaunches itself detached and logs to `%LOCALAPPDATA%\DiscordAppAudioBot\bot.log`. `--no-window` starts it in the tray only.

- **Size:** ~90 MB, of which 88 MB is the Node runtime itself; the app is under 2 MB. Zipped it is about 35 MB.
- **Nothing personal goes in.** Only the files listed above are packed; settings and the DPAPI-encrypted token live in `%APPDATA%\DiscordAppAudioBot` on each user's own PC.
- It is unsigned (injecting the app breaks `node.exe`'s signature, and postject prints a harmless "signature seems corrupted" warning), so SmartScreen warns on first run: *More info → Run anyway*.
