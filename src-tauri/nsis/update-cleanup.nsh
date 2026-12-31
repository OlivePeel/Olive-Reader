; Self-contained helpers to detect an existing Olive Reader portable folder
; and remove old application files and disposable runtime caches while
; preserving library\ and essential user data in data\.

Var TargetHasExistingInstall
Var CleanTargetDir
Var CleanPrevDir
Var CleanCompareDir
Var CleanLen
Var CleanFindHandle
Var CleanEntry
Var CleanDeleteCount
Var CleanSubDir

; Strip any trailing backslashes from the string on top of the stack.
Function StripTrailingBackslash
  Exch $0
  Push $1
  Push $2
  strip_loop:
    StrLen $1 $0
    IntCmp $1 0 strip_done strip_done
    IntOp $1 $1 - 1
    StrCpy $2 $0 1 $1
    StrCmp $2 "\" 0 strip_done
    StrCpy $0 $0 $1
    Goto strip_loop
  strip_done:
  Pop $2
  Pop $1
  Exch $0
FunctionEnd

; Sets $TargetHasExistingInstall to 1 ONLY if $INSTDIR passes safety guards
; and contains positive Olive Reader installation markers.
; Also sets $CleanTargetDir to normalized $INSTDIR.
Function CheckExistingInstallInTargetDir
  StrCpy $TargetHasExistingInstall 0

  Push $INSTDIR
  Call StripTrailingBackslash
  Pop $CleanTargetDir

  ; Safety guard 1: refuse empty paths or drive roots (e.g. C:, C:\)
  StrLen $CleanLen $CleanTargetDir
  ${If} $CleanLen <= 3
    Return
  ${EndIf}

  ; Safety guard 2: refuse well-known system and user root folders
  Push $PROFILE
  Call StripTrailingBackslash
  Pop $CleanCompareDir
  ${If} $CleanTargetDir == $CleanCompareDir
    Return
  ${EndIf}

  Push "$PROFILE\Downloads"
  Call StripTrailingBackslash
  Pop $CleanCompareDir
  ${If} $CleanTargetDir == $CleanCompareDir
    Return
  ${EndIf}

  Push $DESKTOP
  Call StripTrailingBackslash
  Pop $CleanCompareDir
  ${If} $CleanTargetDir == $CleanCompareDir
    Return
  ${EndIf}

  Push $DOCUMENTS
  Call StripTrailingBackslash
  Pop $CleanCompareDir
  ${If} $CleanTargetDir == $CleanCompareDir
    Return
  ${EndIf}

  Push $LOCALAPPDATA
  Call StripTrailingBackslash
  Pop $CleanCompareDir
  ${If} $CleanTargetDir == $CleanCompareDir
    Return
  ${EndIf}

  Push $APPDATA
  Call StripTrailingBackslash
  Pop $CleanCompareDir
  ${If} $CleanTargetDir == $CleanCompareDir
    Return
  ${EndIf}

  Push $PROGRAMFILES
  Call StripTrailingBackslash
  Pop $CleanCompareDir
  ${If} $CleanTargetDir == $CleanCompareDir
    Return
  ${EndIf}

  Push $PROGRAMFILES64
  Call StripTrailingBackslash
  Pop $CleanCompareDir
  ${If} $CleanTargetDir == $CleanCompareDir
    Return
  ${EndIf}

  Push $WINDIR
  Call StripTrailingBackslash
  Pop $CleanCompareDir
  ${If} $CleanTargetDir == $CleanCompareDir
    Return
  ${EndIf}

  Push $SYSDIR
  Call StripTrailingBackslash
  Pop $CleanCompareDir
  ${If} $CleanTargetDir == $CleanCompareDir
    Return
  ${EndIf}

  Push $TEMP
  Call StripTrailingBackslash
  Pop $CleanCompareDir
  ${If} $CleanTargetDir == $CleanCompareDir
    Return
  ${EndIf}

  Push $SMPROGRAMS
  Call StripTrailingBackslash
  Pop $CleanCompareDir
  ${If} $CleanTargetDir == $CleanCompareDir
    Return
  ${EndIf}

  ; Normalize $PreviousInstallDir if present
  StrCpy $CleanPrevDir ""
  ${If} $PreviousInstallDir != ""
    Push $PreviousInstallDir
    Call StripTrailingBackslash
    Pop $CleanPrevDir
  ${EndIf}

  ; Positive marker 1: main executable exists
  ${If} ${FileExists} "$CleanTargetDir\${MAINBINARYNAME}.exe"
    StrCpy $TargetHasExistingInstall 1
    Return
  ${EndIf}

  ; Positive marker 2: previous recorded main binary name exists
  ${If} $OldMainBinaryName != ""
  ${AndIf} ${FileExists} "$CleanTargetDir\$OldMainBinaryName"
    StrCpy $TargetHasExistingInstall 1
    Return
  ${EndIf}

  ; Positive marker 3: uninstaller alongside Olive Reader portable data/library
  ${If} ${FileExists} "$CleanTargetDir\uninstall.exe"
    ${If} ${FileExists} "$CleanTargetDir\data\library.db"
    ${OrIf} ${FileExists} "$CleanTargetDir\library\*.*"
      StrCpy $TargetHasExistingInstall 1
      Return
    ${EndIf}
  ${EndIf}

  ; Positive marker 4: target matches previous install dir with any marker
  ${If} $CleanPrevDir != ""
  ${AndIf} $CleanTargetDir == $CleanPrevDir
    ${If} ${FileExists} "$CleanTargetDir\uninstall.exe"
    ${OrIf} ${FileExists} "$CleanTargetDir\data\library.db"
    ${OrIf} ${FileExists} "$CleanTargetDir\library\*.*"
      StrCpy $TargetHasExistingInstall 1
      Return
    ${EndIf}
  ${EndIf}
FunctionEnd

; Remove old application files and disposable runtime caches inside an
; existing Olive Reader folder while preserving library\ and user data.
Function CleanExistingInstallPreservingLibrary
  Call CheckExistingInstallInTargetDir
  ${If} $TargetHasExistingInstall <> 1
    Return
  ${EndIf}

  DetailPrint "Existing ${PRODUCTNAME} installation detected in $CleanTargetDir"
  DetailPrint "Removing old application files while preserving library and user data..."
  ; Give any just-terminated WebView2 child processes a moment to release handles
  Sleep 400

  ; --- Pass 1 & 2: Clean top-level entries inside $CleanTargetDir ---
  StrCpy $CleanDeleteCount 0
  StrCpy $CleanFindHandle ""
  ClearErrors
  FindFirst $CleanFindHandle $CleanEntry "$CleanTargetDir\*.*"
  IfErrors root_enum_done
  root_enum_loop:
    StrCmp $CleanEntry "" root_enum_done
    StrCmp $CleanEntry "." root_enum_next
    StrCmp $CleanEntry ".." root_enum_next
    StrCmp $CleanEntry "library" root_enum_next
    StrCmp $CleanEntry "data" root_enum_next
    Push $CleanEntry
    IntOp $CleanDeleteCount $CleanDeleteCount + 1
  root_enum_next:
    ClearErrors
    FindNext $CleanFindHandle $CleanEntry
    IfErrors root_enum_done
    Goto root_enum_loop
  root_enum_done:
  ${If} $CleanFindHandle != ""
    FindClose $CleanFindHandle
  ${EndIf}

  root_del_loop:
    IntCmp $CleanDeleteCount 0 root_del_done root_del_done
    Pop $CleanEntry
    IntOp $CleanDeleteCount $CleanDeleteCount - 1
    ${If} ${FileExists} "$CleanTargetDir\$CleanEntry\*.*"
      DetailPrint "Removing old folder: $CleanEntry"
      RMDir /r "$CleanTargetDir\$CleanEntry"
    ${Else}
      DetailPrint "Removing old file: $CleanEntry"
      SetFileAttributes "$CleanTargetDir\$CleanEntry" NORMAL
      Delete "$CleanTargetDir\$CleanEntry"
    ${EndIf}
    Goto root_del_loop
  root_del_done:

  ; --- Pass 1 & 2: Clean disposable entries inside $CleanTargetDir\data ---
  StrCpy $CleanSubDir "$CleanTargetDir\data"
  ${If} ${FileExists} "$CleanSubDir\*.*"
    StrCpy $CleanDeleteCount 0
    StrCpy $CleanFindHandle ""
    ClearErrors
    FindFirst $CleanFindHandle $CleanEntry "$CleanSubDir\*.*"
    IfErrors data_enum_done
    data_enum_loop:
      StrCmp $CleanEntry "" data_enum_done
      StrCmp $CleanEntry "." data_enum_next
      StrCmp $CleanEntry ".." data_enum_next
      StrCmp $CleanEntry "library.db" data_enum_next
      StrCmp $CleanEntry "library.db-wal" data_enum_next
      StrCmp $CleanEntry "library.db-shm" data_enum_next
      StrCmp $CleanEntry "library.db-journal" data_enum_next
      StrCmp $CleanEntry "settings.json" data_enum_next
      StrCmp $CleanEntry "anilist.json" data_enum_next
      StrCmp $CleanEntry "suwayomi" data_enum_next
      StrCmp $CleanEntry "fonts" data_enum_next
      StrCmp $CleanEntry "exports" data_enum_next
      StrCmp $CleanEntry "cache" data_enum_next
      Push $CleanEntry
      IntOp $CleanDeleteCount $CleanDeleteCount + 1
    data_enum_next:
      ClearErrors
      FindNext $CleanFindHandle $CleanEntry
      IfErrors data_enum_done
      Goto data_enum_loop
    data_enum_done:
    ${If} $CleanFindHandle != ""
      FindClose $CleanFindHandle
    ${EndIf}

    data_del_loop:
      IntCmp $CleanDeleteCount 0 data_del_done data_del_done
      Pop $CleanEntry
      IntOp $CleanDeleteCount $CleanDeleteCount - 1
      ${If} ${FileExists} "$CleanSubDir\$CleanEntry\*.*"
        DetailPrint "Removing old data folder: data\$CleanEntry"
        RMDir /r "$CleanSubDir\$CleanEntry"
      ${Else}
        DetailPrint "Removing old data file: data\$CleanEntry"
        SetFileAttributes "$CleanSubDir\$CleanEntry" NORMAL
        Delete "$CleanSubDir\$CleanEntry"
      ${EndIf}
      Goto data_del_loop
    data_del_done:

    ; Retry removing data\webview if a child process released locks late
    ${If} ${FileExists} "$CleanSubDir\webview\*.*"
      Sleep 500
      RMDir /r "$CleanSubDir\webview"
    ${EndIf}
  ${EndIf}

  ; --- Pass 1 & 2: Clean disposable entries inside $CleanTargetDir\data\cache ---
  StrCpy $CleanSubDir "$CleanTargetDir\data\cache"
  ${If} ${FileExists} "$CleanSubDir\*.*"
    StrCpy $CleanDeleteCount 0
    StrCpy $CleanFindHandle ""
    ClearErrors
    FindFirst $CleanFindHandle $CleanEntry "$CleanSubDir\*.*"
    IfErrors cache_enum_done
    cache_enum_loop:
      StrCmp $CleanEntry "" cache_enum_done
      StrCmp $CleanEntry "." cache_enum_next
      StrCmp $CleanEntry ".." cache_enum_next
      StrCmp $CleanEntry "covers" cache_enum_next
      Push $CleanEntry
      IntOp $CleanDeleteCount $CleanDeleteCount + 1
    cache_enum_next:
      ClearErrors
      FindNext $CleanFindHandle $CleanEntry
      IfErrors cache_enum_done
      Goto cache_enum_loop
    cache_enum_done:
    ${If} $CleanFindHandle != ""
      FindClose $CleanFindHandle
    ${EndIf}

    cache_del_loop:
      IntCmp $CleanDeleteCount 0 cache_del_done cache_del_done
      Pop $CleanEntry
      IntOp $CleanDeleteCount $CleanDeleteCount - 1
      ${If} ${FileExists} "$CleanSubDir\$CleanEntry\*.*"
        DetailPrint "Removing stale cache folder: data\cache\$CleanEntry"
        RMDir /r "$CleanSubDir\$CleanEntry"
      ${Else}
        DetailPrint "Removing stale cache file: data\cache\$CleanEntry"
        SetFileAttributes "$CleanSubDir\$CleanEntry" NORMAL
        Delete "$CleanSubDir\$CleanEntry"
      ${EndIf}
      Goto cache_del_loop
    cache_del_done:
  ${EndIf}

  ClearErrors
FunctionEnd
