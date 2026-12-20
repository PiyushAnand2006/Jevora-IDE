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
      StrCpy $R8 "$R8\resources\jevora-backend\_internal\vault"
      ${If} ${FileExists} "$R8\*.*"
        SetShellVarContext current
        CreateDirectory "$APPDATA\Jevora IDE"
        StrCpy $R9 "$APPDATA\Jevora IDE\vault"
        ${If} ${FileExists} "$R9\*.*"
          StrCpy $R9 "$APPDATA\Jevora IDE\vault-pre-0.5.9"
        ${EndIf}
        ClearErrors
        Rename "$R8" "$R9"
        ${If} ${Errors}
          SetErrorLevel 3
          Abort "Could not preserve the previous Jevora vault. Installation stopped."
        ${EndIf}
        ${If} $installMode == "all"
          SetShellVarContext all
        ${EndIf}
      ${EndIf}
    ${EndIf}
  !macroend
!endif
