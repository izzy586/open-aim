; installer script, packages the win-unpacked build with makensis
Unicode True
RequestExecutionLevel user
SetCompressor zlib
Name "openVaim"
OutFile "../dist/openVaim-Setup.exe"
InstallDir "$LOCALAPPDATA\Programs\openVaim"
InstallDirRegKey HKCU "Software\openVaim" "InstallLocation"
VIProductVersion "1.6.0.0"
VIAddVersionKey "ProductName" "openVaim"
VIAddVersionKey "FileVersion" "1.6.0"
VIAddVersionKey "FileDescription" "openVaim 1.6.0 installer"

!include "MUI2.nsh"
!define MUI_ICON "icon.ico"
!define MUI_UNICON "icon.ico"
!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!define MUI_FINISHPAGE_RUN "$INSTDIR\openVaim.exe"
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "English"

Section "openVaim" SecMain
  SetOutPath "$INSTDIR"
  ; Close a running copy so files can be replaced.
  nsExec::ExecToLog 'taskkill /IM openVaim.exe /F'
  File /r "..\dist\win-unpacked\*.*"
  CreateShortcut "$DESKTOP\openVaim.lnk" "$INSTDIR\openVaim.exe"
  CreateDirectory "$SMPROGRAMS\openVaim"
  CreateShortcut "$SMPROGRAMS\openVaim\openVaim.lnk" "$INSTDIR\openVaim.exe"
  CreateShortcut "$SMPROGRAMS\openVaim\Uninstall openVaim.lnk" "$INSTDIR\Uninstall openVaim.exe"
  WriteUninstaller "$INSTDIR\Uninstall openVaim.exe"
  WriteRegStr HKCU "Software\openVaim" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\openVaim" "DisplayName" "openVaim"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\openVaim" "DisplayVersion" "1.6.0"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\openVaim" "Publisher" "izzy586"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\openVaim" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\openVaim" "UninstallString" '"$INSTDIR\Uninstall openVaim.exe"'
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\openVaim" "DisplayIcon" "$INSTDIR\openVaim.exe"
  WriteRegDWORD HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\openVaim" "NoModify" 1
  WriteRegDWORD HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\openVaim" "NoRepair" 1
SectionEnd

Section "Uninstall"
  nsExec::ExecToLog 'taskkill /IM openVaim.exe /F'
  RMDir /r "$INSTDIR"
  Delete "$DESKTOP\openVaim.lnk"
  RMDir /r "$SMPROGRAMS\openVaim"
  DeleteRegKey HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\openVaim"
  DeleteRegKey HKCU "Software\openVaim"
SectionEnd
