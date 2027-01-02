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
  # Resolve the application folder before extraction, shortcuts and registry writes.
  # A portable layout owns app, data and dev-data as siblings, even after its root is renamed.
  !macro checodeNormalizeInstDir
    Push $0
    Push $1
    Push $2
    Push $3
    Push $4
    Push $5

    # Trim trailing backslash unless drive root (e.g. D:\)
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

    # Prefer the marked portable root over a flat DataHome nested inside it. For older
    # layouts without a receipt, keep the nearest DataHome or the parent of a protected subtree.
    StrCpy $3 "$INSTDIR"
    StrCpy $4 ""
    StrCpy $5 ""
    checodeWalkLoop:
      StrLen $0 "$3"
      ${If} $0 <= 3
        Goto checodeWalkDone
      ${EndIf}
      ${If} ${FileExists} "$3\.checode-layout"
        StrCpy $5 "$3"
        Goto checodeWalkDone
      ${EndIf}

      ${GetFileName} "$3" $1
      ${GetParent} "$3" $2

      # Remember the parent of the highest protected segment encountered while walking up,
      # only when that parent itself carries a CheCode root marker.
      ${If} $1 == "userdata"
      ${OrIf} $1 == "tools"
      ${OrIf} $1 == "providers"
      ${OrIf} $1 == "accounts"
      ${OrIf} $1 == "worktrees"
      ${OrIf} $1 == "service"
      ${OrIf} $1 == "cache"
      ${OrIf} $1 == "tmp"
      ${OrIf} $1 == "logs"
        ${If} $2 != ""
          ${GetFileName} "$2" $0
          ${If} $0 == "Checode"
          ${OrIf} ${FileExists} "$2\.checode-layout"
          ${OrIf} ${FileExists} "$2\location.json"
          ${OrIf} ${FileExists} "$2\app\.checode-app-install"
            StrCpy $4 "$2"
          ${EndIf}
        ${EndIf}
      ${EndIf}

      ${If} $5 == ""
        ${If} $1 == "Checode"
        ${OrIf} ${FileExists} "$3\location.json"
        ${OrIf} ${FileExists} "$3\userdata\*.*"
        ${OrIf} ${FileExists} "$3\accounts\*.*"
        ${OrIf} ${FileExists} "$3\worktrees\*.*"
        ${OrIf} ${FileExists} "$3\providers\*.*"
        ${OrIf} ${FileExists} "$3\tools\*.*"
          StrCpy $5 "$3"
        ${EndIf}
      ${EndIf}

      ${If} $2 == ""
      ${OrIf} $2 == "$3"
        Goto checodeWalkDone
      ${EndIf}
      StrCpy $3 "$2"
      Goto checodeWalkLoop

    checodeWalkDone:
    ${If} $5 != ""
      StrCpy $INSTDIR "$5\app"
    ${ElseIf} $4 != ""
      StrCpy $INSTDIR "$4\app"
    ${EndIf}

    Pop $5
    Pop $4
    Pop $3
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
  # Prefer an existing flat DataHome, then a portable layout provisioned for this account.
  # Free space only decides between fresh locations.
  StrCpy $cheDefaultDataInstDir ""
  Push $0
  Push $1
  Push $2
  !insertmacro GetDParameter $2
  ${If} $hasPerUserInstallation == "0"
  ${AndIf} $hasPerMachineInstallation == "0"
  ${AndIf} $2 == ""
    # electron-builder probes PowerShell later, when it checks for a running app.
    StrCpy $2 "$WINDIR\Sysnative\WindowsPowerShell\v1.0\powershell.exe"
    ${IfNot} ${FileExists} "$2"
      StrCpy $2 "$SYSDIR\WindowsPowerShell\v1.0\powershell.exe"
    ${EndIf}
    nsExec::ExecToStack /TIMEOUT=${POWERSHELL_TIMEOUT_MS} `"$2" -NoProfile -NonInteractive -C "[Console]::OutputEncoding = [Text.Encoding]::UTF8; $$ErrorActionPreference = 'Stop'; \
      $$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value; \
      $$choices = foreach ($$d in [IO.DriveInfo]::GetDrives()) { \
      if ($$d.DriveType -ne 'Fixed' -or $$d.Name -notmatch '^[D-Z]:' -or !$$d.IsReady) { continue }; \
      $$root = Join-Path $$d.Name 'Checode'; $$flat = Join-Path $$root 'location.json'; $$receipt = Join-Path $$root '.checode-layout'; \
      $$rank = 2; $$date = [DateTimeOffset]::MaxValue; $$free = 0; \
      try { if (Test-Path -LiteralPath $$flat -PathType Leaf) { \
      $$rank = 0; try { $$date = [DateTimeOffset]::Parse((Get-Content -Raw -LiteralPath $$flat | ConvertFrom-Json).createdAt) } catch {} \
      } elseif (Test-Path -LiteralPath $$receipt) { \
      $$scope = (Get-Content -Raw -LiteralPath $$receipt).Trim(); $$data = Join-Path $$root 'data'; \
      $$appScope = Join-Path $$root 'app\checode-install-scope'; if ((Test-Path -LiteralPath $$appScope) -and (Get-Content -Raw -LiteralPath $$appScope).Trim() -cne $$scope) { continue }; \
      if (!([IO.Directory]::Exists($$data)) -or ([IO.File]::GetAttributes($$data) -band [IO.FileAttributes]::ReparsePoint)) { continue }; \
      if ($$scope -ceq 'all') { $$profile = Join-Path $$data $$sid; if (!([IO.Directory]::Exists($$profile)) -or ([IO.File]::GetAttributes($$profile) -band [IO.FileAttributes]::ReparsePoint)) { continue } } elseif (!$$scope.StartsWith('user:', [StringComparison]::Ordinal) -or $$scope.Substring(5) -ine $$sid) { continue }; \
      $$rank = 1 \
      } else { $$free = $$d.AvailableFreeSpace }; \
      [PSCustomObject]@{ Rank = $$rank; Created = $$date; Free = $$free; Root = $$root } } catch {} }; \
      $$pick = $$choices | Sort-Object Rank, Created, @{Expression='Free'; Descending=$$true}, Root | Select-Object -First 1; \
      if ($$pick) { [Console]::Write((Join-Path $$pick.Root 'app')) }"`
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
  # Write CheCode app-directory ownership marker so uninstaller can verify $INSTDIR belongs to CheCode
  FileOpen $0 "$INSTDIR\.checode-app-install" w
  ${If} $0 != ""
    FileWrite $0 "${APP_ID}$\r$\n"
    FileClose $0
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

!ifdef BUILD_UNINSTALLER
  !macro customRemoveFiles
    # A legacy install location may name the layout root. Remove or roll back its verified
    # app directory and unlink junctions in place.
    Push $INSTDIR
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

    checodeInspectRemoveDir:
    System::Call 'kernel32::GetFileAttributesW(w "$INSTDIR")i.r0'
    ${If} $0 != -1
      IntOp $1 $0 & 0x0400
      ${If} $1 != 0
        SetOutPath $TEMP
        System::Call 'kernel32::RemoveDirectoryW(w "$INSTDIR")i.r0'
        Goto checodeRemoveDone
      ${EndIf}
    ${EndIf}

    ${If} ${FileExists} "$INSTDIR\.checode-layout"
    ${OrIf} ${FileExists} "$INSTDIR\location.json"
    ${OrIf} ${FileExists} "$INSTDIR\userdata\*.*"
    ${OrIf} ${FileExists} "$INSTDIR\accounts\*.*"
    ${OrIf} ${FileExists} "$INSTDIR\worktrees\*.*"
    ${OrIf} ${FileExists} "$INSTDIR\providers\*.*"
    ${OrIf} ${FileExists} "$INSTDIR\tools\*.*"
      DetailPrint "Preserving CheCode data at $INSTDIR."
      ${If} ${FileExists} "$INSTDIR\app\.checode-app-install"
      ${OrIf} ${FileExists} "$INSTDIR\app\${APP_FILENAME}.exe"
        StrCpy $INSTDIR "$INSTDIR\app"
        Goto checodeInspectRemoveDir
      ${EndIf}
      Goto checodeRemoveDone
    ${EndIf}

    ${IfNot} ${FileExists} "$INSTDIR\.checode-app-install"
    ${AndIfNot} ${FileExists} "$INSTDIR\${APP_FILENAME}.exe"
      DetailPrint "Refusing recursive delete on unverified directory $INSTDIR (missing .checode-app-install marker)."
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
        Pop $INSTDIR
        Abort `Can't rename "$INSTDIR" to "$PLUGINSDIR\old-install".`
      ${EndIf}
    ${EndIf}

    SetOutPath $TEMP
    RMDir /r "$INSTDIR"

    checodeRemoveDone:
    Pop $1
    Pop $0
    Pop $INSTDIR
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
