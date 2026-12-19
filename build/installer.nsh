; Extra NSIS steps for the RelayDesk installer.

!macro customUnInstall
  ; Stop the tray app (and its input helper) before files are removed.
  nsExec::Exec 'taskkill /F /IM "RelayDesk.exe" /T'
  ; Remove the "start with Windows" entry if the user had turned it on.
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "RelayDesk"
!macroend
