; PaperGrid native installer. Per-user, no admin. Uninstall never touches library data.
Unicode true
!include "MUI2.nsh"
!ifndef VERSION
  !define VERSION "0.0.0"
!endif
!ifndef EXE
  !error "pass -DEXE=path"
!endif
!ifndef OUT
  !error "pass -DOUT=path"
!endif
Name "PaperGrid Native"
OutFile "${OUT}"
InstallDir "$LOCALAPPDATA\Programs\PaperGrid Native"
RequestExecutionLevel user
!define MUI_ICON "icon.ico"
!define MUI_UNICON "icon.ico"
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "English"
Section "Install"
  SetOutPath "$INSTDIR"
  File "/oname=PaperGrid Native.exe" "${EXE}"
  WriteUninstaller "$INSTDIR\Uninstall.exe"
  CreateShortCut "$SMPROGRAMS\PaperGrid Native.lnk" "$INSTDIR\PaperGrid Native.exe"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\PaperGridNative" "DisplayName" "PaperGrid Native"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\PaperGridNative" "DisplayVersion" "${VERSION}"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\PaperGridNative" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\PaperGridNative" "InstallLocation" "$INSTDIR"
SectionEnd
Section "Uninstall"
  Delete "$INSTDIR\PaperGrid Native.exe"
  Delete "$INSTDIR\Uninstall.exe"
  Delete "$SMPROGRAMS\PaperGrid Native.lnk"
  RMDir "$INSTDIR"
  DeleteRegKey HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\PaperGridNative"
SectionEnd
