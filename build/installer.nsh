; CapyAgent 0.2.0 NSIS one-time migration from 0.1.x (灵弈).
;
; Verified identity for the released 0.1.2 installer:
;   appId      com.lingyi.gui
;   product    灵弈 (executable/install dir name lingyi)
;   NSIS GUID  d3f15ac5-3b69-557a-8e92-5c75885cbbe1
;   uninstall  HKCU\Software\Microsoft\Windows\CurrentVersion\Uninstall\d3f15ac5-3b69-557a-8e92-5c75885cbbe1
;   install    %LOCALAPPDATA%\Programs\lingyi
;   shortcuts  Desktop\灵弈.lnk, Start Menu\Programs\灵弈.lnk
;
; electron-builder reuses the same GUID (nsis.guid in electron-builder.yml), so
; the uninstall key is shared and an in-place upgrade leaves one entry. This
; include only removes legacy shortcuts/executables when the old executable is
; actually present in $INSTDIR; it never deletes unrelated files and never
; deletes the legacy data root (the first-launch migration handles user data).

!macro customInstall
  IfFileExists "$INSTDIR\灵弈.exe" 0 CapyLegacyInstallDone
    Delete "$DESKTOP\灵弈.lnk"
    Delete "$SMPROGRAMS\灵弈.lnk"
    Delete "$INSTDIR\灵弈.exe"
    Delete "$INSTDIR\Uninstall 灵弈.exe"
  CapyLegacyInstallDone:
!macroend
