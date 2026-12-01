!include "StrFunc.nsh"
!ifdef BUILD_UNINSTALLER
  ${UnStrRep}
  !define CheStrRep '${UnStrRep}'
!else
  ${StrRep}
  !define CheStrRep '${StrRep}'
  Var cheAppWasRunning
!endif

!macro preInit
  # On fresh installs (when no prior InstallLocation exists), default $INSTDIR onto a fixed
  # non-C data drive (<Drive>:\Checode\app) so binaries stay isolated in `app\` while user
  # state (`userdata\`, `providers\`, `tools\`, `accounts\`, `worktrees\`) lives in `<Drive>:\Checode\`.
  # Upgrades preserve existing $INSTDIR and replace only `app\`, never touching user data.
  Push $0
  Push $1
  ${If} $InstDir == ""
  ${AndIf} $IsPowerShellAvailable == 0
    nsExec::ExecToStack /TIMEOUT=${POWERSHELL_TIMEOUT_MS} `"$PowerShellPath" -NoProfile -NonInteractive -C "[Console]::OutputEncoding = [Text.Encoding]::UTF8; $$fixed = @(Get-CimInstance Win32_LogicalDisk -Filter 'DriveType=3' | Where-Object { $$_.DeviceID -match '^[D-Z]:$$' }); $$sticky = $$fixed | Where-Object { Test-Path ($$_.DeviceID + '\Checode\location.json') } | Sort-Object FreeSpace -Descending | Select-Object -First 1; $$pick = if ($$sticky) { $$sticky } else { $$fixed | Sort-Object FreeSpace -Descending | Select-Object -First 1 }; if ($$pick) { [Console]::Write($$pick.DeviceID + '\Checode\app') }"`
    Pop $0
    Pop $1
    ${If} $0 == 0
    ${AndIf} $1 != ""
      StrCpy $INSTDIR "$1"
    ${EndIf}
  ${EndIf}
  Pop $1
  Pop $0
!macroend

!macro customInstall
  # If the user chose a parent data root (containing location.json or userdata\) in the directory picker
  # without the `\app` subdirectory, isolate binaries inside `$INSTDIR\app` so uninstall/upgrades stay data-safe.
  ${If} ${FileExists} "$INSTDIR\location.json"
  ${OrIf} ${FileExists} "$INSTDIR\userdata\*.*"
    StrCpy $INSTDIR "$INSTDIR\app"
  ${EndIf}

  !ifndef DO_NOT_CREATE_START_MENU_SHORTCUT
    ${IfNot} ${FileExists} "$newStartMenuLink"
      !insertmacro createMenuDirectory
      CreateShortCut "$newStartMenuLink" "$appExe" "" "$appExe" 0 "" "" "${APP_DESCRIPTION}"
      ClearErrors
      WinShell::SetLnkAUMI "$newStartMenuLink" "${APP_ID}"
    ${EndIf}
  !endif

  # The template relaunches after a silent install only with --force-run, which WinGet does not pass.
  ${If} ${Silent}
  ${AndIfNot} ${isForceRun}
  ${AndIf} $cheAppWasRunning == 1
    HideWindow
    ${StdUtils.ExecShellAsUser} $0 "$launchLink" "open" ""
  ${EndIf}
!macroend

!macro customAppRunningMessages
  !ifndef BUILD_UNINSTALLER
    StrCpy $cheAppWasRunning 1
  !endif
  Push $0
  Push $1
  ${If} $IsPowerShellAvailable == 0
    System::Call 'kernel32::SetEnvironmentVariable(t "CHECODE_INSTALL_DIR", t "$INSTDIR")'
    nsExec::ExecToStack /TIMEOUT=${POWERSHELL_TIMEOUT_MS} `"$PowerShellPath" -NoProfile -NonInteractive -C "[Console]::OutputEncoding = [Text.Encoding]::UTF8; Get-CimInstance -ClassName Win32_Process | Where-Object { $$_.ExecutablePath -and [IO.Path]::GetDirectoryName($$_.ExecutablePath) -eq $$env:CHECODE_INSTALL_DIR } | ForEach-Object { [IO.Path]::GetFileNameWithoutExtension($$_.ExecutablePath) } | Where-Object { $$_ -in 'CheCode (Alpha)', 'CheCode (Beta)', 'CheCode (Nightly)' } | Select-Object -First 1 | ForEach-Object { [Console]::Write($$_) }"`
    Pop $0
    Pop $1
    System::Call 'kernel32::SetEnvironmentVariable(t "CHECODE_INSTALL_DIR", p 0)'
    ${If} $0 == 0
      ${If} $1 == "CheCode (Alpha)"
      ${OrIf} $1 == "CheCode (Beta)"
      ${OrIf} $1 == "CheCode (Nightly)"
        ${CheStrRep} $appRunningMessage $appRunningMessage "${PRODUCT_NAME}" $1
        ${CheStrRep} $appClosingMessage $appClosingMessage "${PRODUCT_NAME}" $1
        ${CheStrRep} $appCannotBeClosedMessage $appCannotBeClosedMessage "${PRODUCT_NAME}" $1
      ${EndIf}
    ${EndIf}
  ${EndIf}
  Pop $1
  Pop $0
!macroend
