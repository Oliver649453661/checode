!include "StrFunc.nsh"
!ifdef BUILD_UNINSTALLER
  ${UnStrRep}
  !define CheStrRep '${UnStrRep}'
!else
  ${StrRep}
  !define CheStrRep '${StrRep}'
  Var cheAppWasRunning
  Var cheDefaultDataInstDir
!endif

!ifndef BUILD_UNINSTALLER
  # Normalize $INSTDIR BEFORE file extraction, shortcut creation, or InstallLocation registry writes:
  # 1. Strip trailing backslashes.
  # 2. Redirect DataHome roots (<Drive>:\Checode or any dir holding location.json / userdata)
  #    and protected DataHome subdirectories (userdata, providers, accounts, worktrees, service,
  #    cache, tmp, logs) onto <DataRoot>\app so upgrades/uninstalls never overwrite or delete user data.
  # 3. Guard against NTFS reparse points / junctions (FILE_ATTRIBUTE_REPARSE_POINT = 0x400) pointing
  #    at a DataHome root.
  !macro checodeNormalizeInstDir
    Push $0
    Push $1
    Push $2

    # Trim trailing backslash unless drive root (e.g. D: drive)
    StrLen $0 "$INSTDIR"
    ${If} $0 > 3
      StrCpy $1 "$INSTDIR" 1 -1
      ${If} $1 == "\"
        IntOp $0 $0 - 1
        StrCpy $INSTDIR "$INSTDIR" $0
      ${EndIf}
    ${EndIf}

    # If fresh install fell back to per-user C: default after PAGE_INSTALL_MODE and we resolved a non-C DataHome, restore it
    ${If} $cheDefaultDataInstDir != ""
    ${AndIf} $hasPerUserInstallation == "0"
    ${AndIf} $hasPerMachineInstallation == "0"
      !insertmacro GetDParameter $2
      ${If} $2 == ""
      ${AndIf} $INSTDIR == "$LocalAppData\Programs\${APP_FILENAME}"
        StrCpy $INSTDIR "$cheDefaultDataInstDir"
      ${EndIf}
    ${EndIf}

    # If user selected a protected DataHome child directory (e.g. D:\Checode\userdata), step up to DataHome\app
    ${GetFileName} "$INSTDIR" $1
    ${GetParent} "$INSTDIR" $2
    ${If} $1 == "userdata"
    ${OrIf} $1 == "providers"
    ${OrIf} $1 == "accounts"
    ${OrIf} $1 == "worktrees"
    ${OrIf} $1 == "service"
    ${OrIf} $1 == "cache"
    ${OrIf} $1 == "tmp"
    ${OrIf} $1 == "logs"
      ${If} $2 != ""
        StrCpy $INSTDIR "$2\app"
      ${EndIf}
    ${EndIf}

    # If $INSTDIR is named `\Checode` directly (bypassing assistedInstaller's substring check) or holds DataHome markers, isolate into `\app`
    ${GetFileName} "$INSTDIR" $1
    ${If} $1 == "Checode"
    ${OrIf} ${FileExists} "$INSTDIR\location.json"
    ${OrIf} ${FileExists} "$INSTDIR\userdata\*.*"
    ${OrIf} ${FileExists} "$INSTDIR\accounts\*.*"
    ${OrIf} ${FileExists} "$INSTDIR\worktrees\*.*"
      StrCpy $INSTDIR "$INSTDIR\app"
    ${EndIf}

    # Reparse-point / junction check (0x0400): never extract directly over a symlink/junction to a DataHome root
    System::Call 'kernel32::GetFileAttributesW(w "$INSTDIR")i.r0'
    ${If} $0 != -1
      IntOp $1 $0 & 0x0400
      ${If} $1 != 0
      ${AndIf} ${FileExists} "$INSTDIR\location.json"
        StrCpy $INSTDIR "$INSTDIR\app"
      ${EndIf}
    ${EndIf}

    Pop $2
    Pop $1
    Pop $0
  !macroend
!endif

!macro customHeader
  !ifndef BUILD_UNINSTALLER
    # Runs immediately BEFORE Section "install" (installSection.nsh) so $appExe, uninstallOldVersion,
    # extractEmbeddedAppPackage, and registryAddInstallInfo all see the sanitized `<DataRoot>\app` path.
    Section "-checodePrepareInstDir"
      !insertmacro checodeNormalizeInstDir
    SectionEnd
  !endif
!macroend

!macro customInit
  # Runs in .onInit AFTER initMultiUser, so initMultiUser cannot overwrite our fresh-install `<Drive>:\Checode\app` target.
  # Sticky `location.json` drives are selected deterministically (createdAt ascending, then drive letter D..Z),
  # using FreeSpace descending ONLY on initial setup when no sticky DataHome exists yet.
  StrCpy $cheDefaultDataInstDir ""
  Push $0
  Push $1
  Push $2
  !insertmacro GetDParameter $2
  ${If} $hasPerUserInstallation == "0"
  ${AndIf} $hasPerMachineInstallation == "0"
  ${AndIf} $2 == ""
  ${AndIf} $IsPowerShellAvailable == 0
    nsExec::ExecToStack /TIMEOUT=${POWERSHELL_TIMEOUT_MS} `"$PowerShellPath" -NoProfile -NonInteractive -C "[Console]::OutputEncoding = [Text.Encoding]::UTF8; $$fixed = @(Get-CimInstance Win32_LogicalDisk -Filter 'DriveType=3' | Where-Object { $$_.DeviceID -match '^[D-Z]:$$' }); $$sticky = @($$fixed | Where-Object { Test-Path ($$_.DeviceID + '\Checode\location.json') } | ForEach-Object { $$ts = [DateTimeOffset]::MaxValue; try { $$m = Get-Content -Raw ($$_.DeviceID + '\Checode\location.json') | ConvertFrom-Json; if ($$m.createdAt) { $$ts = [DateTimeOffset]::Parse([string]$$m.createdAt) } } catch {}; [PSCustomObject]@{ Drive = $$_; CreatedAt = $$ts; Letter = $$_.DeviceID } } | Sort-Object CreatedAt, Letter | Select-Object -First 1); $$pick = if ($$sticky.Count -gt 0) { $$sticky[0].Drive } else { $$fixed | Sort-Object FreeSpace -Descending | Select-Object -First 1 }; if ($$pick) { [Console]::Write($$pick.DeviceID + '\Checode\app') }"`
    Pop $0
    Pop $1
    ${If} $0 == 0
    ${AndIf} $1 != ""
      StrCpy $cheDefaultDataInstDir "$1"
      StrCpy $INSTDIR "$1"
    ${EndIf}
  ${EndIf}
  Pop $2
  Pop $1
  Pop $0
  !insertmacro checodeNormalizeInstDir
!macroend

!macro customInstall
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

!ifdef BUILD_UNINSTALLER
  !macro customRemoveFiles
    # Safe app-only removal:
    # 1. Never recursively delete a DataHome root (`location.json` / `userdata` / `accounts` / `worktrees`).
    # 2. If $INSTDIR is an NTFS reparse point / junction (0x0400), remove only the link stub, never the target tree.
    # 3. On full uninstall (not upgrade), clean up the user's Scheduled Task ONLY when both Task Principal UserId
    #    and executable/base-dir path match this installation instance.
    Push $0
    Push $1

    ${IfNot} ${isUpdated}
    ${AndIf} $IsPowerShellAvailable == 0
      System::Call 'kernel32::SetEnvironmentVariable(t "CHECODE_UNINSTALL_DIR", t "$INSTDIR")'
      nsExec::ExecToStack /TIMEOUT=${POWERSHELL_TIMEOUT_MS} `"$PowerShellPath" -NoProfile -NonInteractive -C "$$inst = [IO.Path]::GetFullPath($$env:CHECODE_UNINSTALL_DIR).TrimEnd('\'); $$parent = [IO.Path]::GetDirectoryName($$inst); $$tn = 'checode-' + $$env:USERDOMAIN + '-' + $$env:USERNAME; $$uid = $$env:USERDOMAIN + '\' + $$env:USERNAME; try { $$xmlText = (& schtasks.exe /Query /TN $$tn /XML 2>$$null) -join [Environment]::NewLine; if ($$LASTEXITCODE -eq 0 -and $$xmlText) { [xml]$$doc = $$xmlText; $$taskUser = [string]$$doc.Task.Principals.Principal.UserId; $$argsText = [string]$$doc.Task.Actions.Exec.Arguments; if (($$taskUser -ieq $$uid) -and ($$argsText.IndexOf($$inst, [StringComparison]::OrdinalIgnoreCase) -ge 0 -or ($$parent -and (Test-Path (Join-Path $$parent 'location.json')) -and $$argsText.IndexOf($$parent, [StringComparison]::OrdinalIgnoreCase) -ge 0))) { & schtasks.exe /End /TN $$tn 2>$$null | Out-Null; & schtasks.exe /Delete /TN $$tn /F 2>$$null | Out-Null } } } catch {}"`
      Pop $0
      Pop $1
      System::Call 'kernel32::SetEnvironmentVariable(t "CHECODE_UNINSTALL_DIR", p 0)'
    ${EndIf}

    System::Call 'kernel32::GetFileAttributesW(w "$INSTDIR")i.r0'
    ${If} $0 != -1
      IntOp $1 $0 & 0x0400
      ${If} $1 != 0
        SetOutPath $TEMP
        System::Call 'kernel32::RemoveDirectoryW(w "$INSTDIR")i.r0'
        Goto checodeRemoveDone
      ${EndIf}
    ${EndIf}

    ${If} ${FileExists} "$INSTDIR\location.json"
    ${OrIf} ${FileExists} "$INSTDIR\userdata\*.*"
    ${OrIf} ${FileExists} "$INSTDIR\accounts\*.*"
    ${OrIf} ${FileExists} "$INSTDIR\worktrees\*.*"
      DetailPrint "Refusing recursive delete on DataHome directory $INSTDIR; preserving userdata, accounts, providers, and worktrees."
      ${If} ${FileExists} "$INSTDIR\app\*.*"
        SetOutPath $TEMP
        RMDir /r "$INSTDIR\app"
      ${EndIf}
      Goto checodeRemoveDone
    ${EndIf}

    ${If} ${isUpdated}
      CreateDirectory "$PLUGINSDIR\old-install"
      Push ""
      Call un.atomicRMDir
      Pop $R0
      ${If} $R0 != 0
        DetailPrint "File is busy, aborting: $R0"
        Push ""
        Call un.restoreFiles
        Pop $R0
        Pop $1
        Pop $0
        Abort `Can't rename "$INSTDIR" to "$PLUGINSDIR\old-install".`
      ${EndIf}
    ${EndIf}

    SetOutPath $TEMP
    RMDir /r "$INSTDIR"

    checodeRemoveDone:
    Pop $1
    Pop $0
  !macroend
!endif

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
