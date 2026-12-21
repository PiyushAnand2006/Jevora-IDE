; Before uninstalling pre-0.5.9 builds, preserve their embedded run history.
!ifndef BUILD_UNINSTALLER
  !macro customHeader
    !include "getProcessInfo.nsh"
    Var pid
  !macroend

  !macro customCheckAppRunning
    !insertmacro _CHECK_APP_RUNNING
    ReadRegStr $R8 HKCU "${INSTALL_REGISTRY_KEY}" InstallLocation
    ${If} $R8 != ""
      StrCpy $R5 $R8
      StrCpy $R8 "$R8\resources\jevora-backend\_internal\vault"
      ${If} ${FileExists} "$R8\*.*"
        SetShellVarContext current
        CreateDirectory "$APPDATA\Jevora IDE"
        StrCpy $R9 "$APPDATA\Jevora IDE\vault"
        ${If} ${FileExists} "$R9\*.*"
          StrCpy $R9 "$APPDATA\Jevora IDE\vault-pre-0.5.9"
        ${EndIf}
        ${If} ${FileExists} "$R9\*.*"
          SetErrorLevel 3
          Abort "A previous vault backup already exists. Installation stopped."
        ${EndIf}
        ; The install and profile directories can be on different drives.
        nsExec::ExecToStack '"$SYSDIR\robocopy.exe" "$R8" "$R9" /E /COPY:DAT /DCOPY:DAT /XJ /R:2 /W:1 /NFL /NDL /NJH /NJS /NP'
        Pop $R6
        Pop $R7
        ${If} $R6 == "error"
        ${OrIf} $R6 == "timeout"
        ${OrIf} $R6 >= 8
          SetErrorLevel 3
          Abort "Could not copy the previous Jevora vault. Installation stopped."
        ${EndIf}
        nsExec::ExecToStack '"$SYSDIR\robocopy.exe" "$R8" "$R9" /E /L /COPY:DAT /DCOPY:DAT /XJ /R:0 /W:0 /NFL /NDL /NJH /NJS /NP'
        Pop $R6
        Pop $R7
        ${If} $R6 != 0
          SetErrorLevel 3
          Abort "Could not verify the previous Jevora vault. Installation stopped."
        ${EndIf}
        ; Keep the original on its own drive while the old installation is removed.
        ClearErrors
        GetTempFileName $R7 "$R5\.."
        ${If} ${Errors}
          SetErrorLevel 3
          Abort "Could not create a vault backup location. Installation stopped."
        ${EndIf}
        Delete "$R7"
        ClearErrors
        Rename "$R8" "$R7"
        ${If} ${Errors}
          SetErrorLevel 3
          Abort "Could not move the previous Jevora vault aside. Installation stopped."
        ${EndIf}
        ${If} $installMode == "all"
          SetShellVarContext all
        ${EndIf}
      ${EndIf}
    ${EndIf}
  !macroend
!endif
