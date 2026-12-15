Set WshShell = CreateObject("WScript.Shell")
Set FSO = CreateObject("Scripting.FileSystemObject")
appDir = FSO.GetParentFolderName(WScript.ScriptFullName)

If WshShell.Run("cmd.exe /c net session >nul 2>&1", 0, True) <> 0 Then
  On Error Resume Next
  Set ShellApp = CreateObject("Shell.Application")
  ShellApp.ShellExecute "wscript.exe", """" & WScript.ScriptFullName & """", appDir, "runas", 0
  WScript.Quit
End If

WshShell.CurrentDirectory = appDir
nodeCmd = "node"
If FSO.FileExists("C:\Program Files\nodejs\node.exe") Then
  nodeCmd = """C:\Program Files\nodejs\node.exe"""
End If

' Silent pre-launch auto-update check (waits up to a few seconds, skips cleanly if offline)
If FSO.FileExists(FSO.BuildPath(appDir, "updater.js")) Then
  WshShell.Run "cmd.exe /c " & nodeCmd & " updater.js", 0, True
End If

WshShell.Run "cmd.exe /c " & nodeCmd & " server.js >> startup.log 2>&1", 0, False
WScript.Sleep 1800
On Error Resume Next
Set http = CreateObject("MSXML2.ServerXMLHTTP.6.0")
http.open "GET", "http://127.0.0.1:3737/events", True
http.send
If Err.Number <> 0 Then
  logPath = FSO.BuildPath(appDir, "startup.log")
  If FSO.FileExists(logPath) Then
    WshShell.Run "notepad.exe """ & logPath & """", 1, False
  End If
End If