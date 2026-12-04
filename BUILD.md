# Building the native helper

`AudioCapture.exe` is a self-contained .NET 8 executable that handles WASAPI process loopback capture and Windows DPAPI token encryption. **End users do not need to build it** — download the prebuilt binary from the Releases page.

---

## Prerequisites

- [.NET 8 SDK](https://dotnet.microsoft.com/download/dotnet/8.0) (x64, Windows)
- Windows 10 (build 20348+) or Windows 11

---

## Build command

Open a terminal in the **top-level project folder** (the one containing `package.json` and `README.md`) and run this single line:

```
dotnet publish native\AudioCapture\AudioCapture.csproj -c Release -r win-x64 --self-contained true -p:PublishSingleFile=true -p:EnableCompressionInSingleFile=true -o native\bin
```

> **Copy the line above exactly as-is** — do not include the triple-backtick fences, just the `dotnet publish ...` text itself.

The output `native\bin\AudioCapture.exe` is a ~80 MB single file that includes the .NET runtime, so users who run the bot do not need .NET installed. (Trimming is disabled because COM interop is not trim-safe.)

---

## Verify the build

Run these one at a time and check the output matches:

```
native\bin\AudioCapture.exe list-processes
```
Expected: a JSON array of running processes, e.g. `[{"pid":1234,"name":"explorer","title":"","path":null,"audio":false},...]`. `audio` is `true` for processes currently playing sound; `path` is filled for windowed or playing processes.

```
echo hello | native\bin\AudioCapture.exe dpapi encrypt
```
Expected: a base64 string, e.g. `AQAAANCMnd8BFdERjHoAwE/Cl...` (the payload travels over stdin, never argv)

---

## Notes

- The project targets `net8.0-windows` and uses COM interop — it cannot be cross-compiled on macOS/Linux.
- `AllowUnsafeBlocks` is enabled for the `unsafe` pointer arithmetic in the PCM conversion loop.
- Trimming is disabled (COM interop and DPAPI are not trim-safe); `TrimmerRoots.xml` only matters if it is ever re-enabled.
- Icon extraction and the tray glyph use the `System.Drawing.Common` package. Don't switch to WinForms (`UseWindowsForms`): it pulls in the WindowsDesktop runtime and doubled the helper from 35 to 68 MB plus five WPF DLLs. The tray is plain Win32 (`Shell_NotifyIcon`) in `UiCommands.cs`.
- Subcommands: `list-processes`, `capture`, `pick-window`, `dpapi`, `icons` (exe paths on stdin → base64 PNGs), `tray` (notification-area icon; `open`/`quit` on stdout, `tip <text>`/`live 0|1` on stdin, exits on stdin EOF). An older helper without `icons`/`tray` still works: the bot falls back to PowerShell for icons and runs without a tray icon.
- For a quicker debug build without trimming or single-file bundling: `dotnet build native\AudioCapture\AudioCapture.csproj -c Debug`

---

## Single-file exe (for sharing)

```
npm install
npm run build:exe
```

Output: `dist\DiscordAppAudioBot.exe` (~120 MB): the Node runtime, the app, production `node_modules` and `native\bin\AudioCapture.exe` in one file (a Node single executable application, `scripts/build-exe.js` + `scripts/sea-main.js`). Needs the helper built first.

- Only `src/`, `package.json`, the helper and production dependencies go in — nothing from `%APPDATA%`, so no token, server or channel IDs. Each person who runs it does setup in the window, and their token is encrypted for their own Windows account.
- On launch it unpacks once per build to `%LOCALAPPDATA%\DiscordAppAudioBot\app\<hash>` (older builds are removed) and logs to `%LOCALAPPDATA%\DiscordAppAudioBot\bot.log`.
- The exe is patched to the GUI subsystem, so there is no console; it relaunches itself detached with output going to the log. `--no-window` starts it in the tray only. "Start when I sign in" points the Run entry at the exe itself.
- It is unsigned (injecting the app breaks node.exe's signature), so SmartScreen warns on first run (More info → Run anyway). It has the default Node icon.
