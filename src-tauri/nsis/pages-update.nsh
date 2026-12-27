; Custom update-aware maintenance page shown when a previous installation
; is detected in the registry (or from a legacy WiX installer).

; Whether the user chose in-place update/reinstall/replace (1) or not (0)
Var IsUpdating

; Which radio button was selected the last time the page was shown:
; 1 for the first option and 2 for the second one
Var ReinstallPageCheck

; Text of the page controls
Var ReinstallMessage
Var ReinstallFirstOptionText
Var ReinstallSecondOptionText

; Header subtext shown when upgrading or downgrading
Var ChooseHowToInstallText

; Window handles of the page controls
Var ReinstallDialog
Var ReinstallLabel
Var ReinstallFirstOption
Var ReinstallSecondOption

; State of the first radio button
Var ReinstallSelection

; Values read while looking for a previous WiX installation
Var WixSearchIndex
Var WixSearchKey
Var WixDisplayName
Var WixPublisher
Var WixUninstallString
Var WixMsiexecOffset

; Uninstall registry key of the previous WiX installation FindWixInstall found,
; empty if there is none
Var WixSearchResult

; Values of our own uninstall registry key
Var ExistingUninstallKeyValue
Var ExistingUninstallString

; Whether the previous installation is an $(older) or an $(unknown) version
Var ExistingVersionKind

; Command used to uninstall the previous installation and its exit code
Var UninstallCommand
Var UninstallExitCode

; Looks for a previous WiX installation and sets $WixSearchResult to its
; uninstall registry key, or to an empty string if there is none.
Function FindWixInstall
  StrCpy $WixSearchResult ""
  StrCpy $WixSearchIndex 0
  wix_loop:
    EnumRegKey $WixSearchKey HKLM "${WINDOWSUNINSTKEY}" $WixSearchIndex
    StrCmp $WixSearchKey "" wix_loop_done
    IntOp $WixSearchIndex $WixSearchIndex + 1
    ReadRegStr $WixDisplayName HKLM "${WINDOWSUNINSTKEY}\$WixSearchKey" "DisplayName"
    ReadRegStr $WixPublisher HKLM "${WINDOWSUNINSTKEY}\$WixSearchKey" "Publisher"
    StrCmp "$WixDisplayName$WixPublisher" "${PRODUCTNAME}${MANUFACTURER}" 0 wix_loop
    ReadRegStr $WixUninstallString HKLM "${WINDOWSUNINSTKEY}\$WixSearchKey" "UninstallString"
    ${StrCase} $WixUninstallString $WixUninstallString "L"
    ${StrLoc} $WixMsiexecOffset $WixUninstallString "msiexec" ">"
    StrCmp $WixMsiexecOffset 0 0 wix_loop_done
    StrCpy $WixSearchResult "${WINDOWSUNINSTKEY}\$WixSearchKey"
  wix_loop_done:
FunctionEnd

Function PageUpdate
  StrCpy $IsUpdating 0

  Call FindWixInstall
  ${If} $WixSearchResult != ""
    StrCpy $WixUninstallKey "$WixSearchResult"
    Goto compare_version
  ${EndIf}

  ReadRegStr $ExistingUninstallKeyValue SHCTX "${UNINSTKEY}" ""
  ReadRegStr $ExistingUninstallString SHCTX "${UNINSTKEY}" "UninstallString"
  ${IfThen} "$ExistingUninstallKeyValue$ExistingUninstallString" == "" ${|} Abort ${|}

  compare_version:
  StrCpy $ExistingVersionKind "$(older)"
  ${If} $WixUninstallKey != ""
    ReadRegStr $ExistingVersion HKLM "$WixUninstallKey" "DisplayVersion"
  ${Else}
    ReadRegStr $ExistingVersion SHCTX "${UNINSTKEY}" "DisplayVersion"
  ${EndIf}
  ${IfThen} $ExistingVersion == "" ${|} StrCpy $ExistingVersionKind "$(unknown)" ${|}
  StrCpy $R4 "$ExistingVersionKind"

  nsis_tauri_utils::SemverCompare "${VERSION}" $ExistingVersion
  Pop $VersionCompareResult

  StrCpy $ChooseHowToInstallText "$(chooseHowToInstall)"

  ; Upgrading
  ${If} $VersionCompareResult = 1
    StrCpy $ReinstallMessage "$(updateMessage)"
    StrCpy $ReinstallFirstOptionText "$(updateInPlaceOption)"
    StrCpy $ReinstallSecondOptionText "$(uninstallBeforeInstalling)"
    !insertmacro MUI_HEADER_TEXT "$(updateTitle)" "$(updateSubtitle)"
  ; Reinstalling the same version
  ${ElseIf} $VersionCompareResult = 0
    StrCpy $ReinstallMessage "$(reinstallMessage)"
    StrCpy $ReinstallFirstOptionText "$(reinstallInPlaceOption)"
    StrCpy $ReinstallSecondOptionText "$(uninstallApp)"
    !insertmacro MUI_HEADER_TEXT "$(alreadyInstalled)" "$(chooseMaintenanceOption)"
  ; Downgrading
  ${ElseIf} $VersionCompareResult = -1
    StrCpy $ReinstallMessage "$(downgradeMessage)"
    !if "${ALLOWDOWNGRADES}" == "true"
      StrCpy $ReinstallFirstOptionText "$(downgradeInPlaceOption)"
    !else
      StrCpy $ReinstallFirstOptionText "$(downgradeInPlaceDisabled)"
    !endif
    StrCpy $ReinstallSecondOptionText "$(uninstallBeforeInstalling)"
    !insertmacro MUI_HEADER_TEXT "$(downgradeTitle)" "$ChooseHowToInstallText"
  ${Else}
    Abort
  ${EndIf}

  ${If} $PassiveMode = 1
  ${OrIf} $UpdateMode = 1
    Call PageLeaveUpdate
  ${Else}
    nsDialogs::Create 1018
    Pop $ReinstallDialog
    ${IfThen} $(^RTL) = 1 ${|} nsDialogs::SetRTL $(^RTL) ${|}

    ${NSD_CreateLabel} 0 0 100% 48u $ReinstallMessage
    Pop $ReinstallLabel

    ${NSD_CreateRadioButton} 20u 58u -20u 12u $ReinstallFirstOptionText
    Pop $ReinstallFirstOption
    !if "${ALLOWDOWNGRADES}" == "false"
      ${IfThen} $VersionCompareResult = -1 ${|} EnableWindow $ReinstallFirstOption 0 ${|}
    !endif
    ${NSD_OnClick} $ReinstallFirstOption PageUpdateSelection

    ${NSD_CreateRadioButton} 20u 78u -20u 12u $ReinstallSecondOptionText
    Pop $ReinstallSecondOption
    ${NSD_OnClick} $ReinstallSecondOption PageUpdateSelection

    !if "${ALLOWDOWNGRADES}" == "false"
      ${If} $VersionCompareResult = -1
        SendMessage $ReinstallSecondOption ${BM_SETCHECK} ${BST_CHECKED} 0
        StrCpy $ReinstallPageCheck 2
      ${ElseIf} $ReinstallPageCheck <> 2
        SendMessage $ReinstallFirstOption ${BM_SETCHECK} ${BST_CHECKED} 0
      ${Else}
        SendMessage $ReinstallSecondOption ${BM_SETCHECK} ${BST_CHECKED} 0
      ${EndIf}
    !else
      ${If} $ReinstallPageCheck <> 2
        SendMessage $ReinstallFirstOption ${BM_SETCHECK} ${BST_CHECKED} 0
      ${Else}
        SendMessage $ReinstallSecondOption ${BM_SETCHECK} ${BST_CHECKED} 0
      ${EndIf}
    !endif

    !if "${ALLOWDOWNGRADES}" == "false"
      ${If} $VersionCompareResult = -1
        ${NSD_SetFocus} $ReinstallSecondOption
      ${Else}
        ${NSD_SetFocus} $ReinstallFirstOption
      ${EndIf}
    !else
      ${NSD_SetFocus} $ReinstallFirstOption
    !endif

    nsDialogs::Show
  ${EndIf}
FunctionEnd

Function PageUpdateSelection
  ${NSD_GetState} $ReinstallFirstOption $ReinstallSelection
  ${If} $ReinstallSelection == ${BST_CHECKED}
    StrCpy $ReinstallPageCheck 1
  ${Else}
    StrCpy $ReinstallPageCheck 2
  ${EndIf}
FunctionEnd

Function PageLeaveUpdate
  ; If migrating from WiX, always uninstall first
  ${If} $WixUninstallKey != ""
    Goto reinst_uninstall
  ${EndIf}

  ; In update or passive mode, update in place cleanly without separate uninstaller UI
  ${If} $UpdateMode = 1
  ${OrIf} $PassiveMode = 1
    StrCpy $IsUpdating 1
    Goto reinst_done
  ${EndIf}

  ${NSD_GetState} $ReinstallFirstOption $ReinstallSelection
  ${If} $ReinstallSelection == ${BST_CHECKED}
    StrCpy $IsUpdating 1
    Goto reinst_done
  ${EndIf}

  reinst_uninstall:
    HideWindow
    ClearErrors

    ${If} $WixUninstallKey != ""
      ReadRegStr $UninstallCommand HKLM "$WixUninstallKey" "UninstallString"
      ExecWait '$UninstallCommand' $UninstallExitCode
    ${Else}
      Call GetPreviousInstallLocation
      ReadRegStr $UninstallCommand SHCTX "${UNINSTKEY}" "UninstallString"
      ${IfThen} $UpdateMode = 1 ${|} StrCpy $UninstallCommand "$UninstallCommand /UPDATE" ${|}
      ${IfThen} $PassiveMode = 1 ${|} StrCpy $UninstallCommand "$UninstallCommand /P" ${|}
      StrCpy $UninstallCommand "$UninstallCommand _?=$PreviousInstallDir"
      ExecWait '$UninstallCommand' $UninstallExitCode
    ${EndIf}

    BringToFront

    ${IfThen} ${Errors} ${|} StrCpy $UninstallExitCode 2 ${|}

    ${If} $UninstallExitCode <> 0
    ${OrIf} ${FileExists} "$INSTDIR\${MAINBINARYNAME}.exe"
      ${If} $WixUninstallKey != ""
      ${AndIf} $UninstallExitCode = 1602
        Abort
      ${EndIf}

      ${If} $UninstallExitCode = 1
        Abort
      ${EndIf}

      MessageBox MB_ICONEXCLAMATION "$(unableToUninstall)"
      Abort
    ${EndIf}

    ${If} $WixUninstallKey == ""
    ${AndIf} $PreviousInstallDir != ""
      Delete "$PreviousInstallDir\uninstall.exe"
      RMDir "$PreviousInstallDir"
    ${EndIf}

    ; On same-version maintenance, choosing "Uninstall" exits cleanly instead of reinstalling
    ${If} $WixUninstallKey == ""
    ${AndIf} $VersionCompareResult = 0
      Quit
    ${EndIf}

  reinst_done:
FunctionEnd
