' Starts the bot with no console window. The bot shows a tray icon;
' click it to open the app window, right-click it to quit.
' Arguments are passed through to the bot (start-with-Windows uses --no-window).
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh  = CreateObject("WScript.Shell")
sh.CurrentDirectory = fso.GetParentFolderName(WScript.ScriptFullName)
args = ""
For Each a In WScript.Arguments
  If a = "--no-window" Then args = args & " --no-window"
Next
sh.Run "cmd /c npm start --" & args, 0, False
