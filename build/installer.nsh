; Close existing Jevora processes before replacing locked application files.

!macro customInit
  nsExec::ExecToLog 'taskkill /IM "Jevora IDE.exe" /F /T'
  Sleep 750
!macroend

!macro customCheckAppInUse
  nsExec::ExecToLog 'taskkill /IM "Jevora IDE.exe" /F /T'
  Sleep 750
!macroend
