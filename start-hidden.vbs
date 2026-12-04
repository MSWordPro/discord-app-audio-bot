' Starts the bot with no console and no window (used for start-with-Windows).
' The bot shows a tray icon; click it to open the app window.
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh  = CreateObject("WScript.Shell")
sh.CurrentDirectory = fso.GetParentFolderName(WScript.ScriptFullName)
sh.Run "cmd /c npm start -- --no-window", 0, False
