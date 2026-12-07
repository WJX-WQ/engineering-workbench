; The application and user ledger deliberately live in separate locations.
; The standard MUI directory page selects the permanent application folder.
; Use NSIS's Unicode file extraction directly. Avoid nested ZIP/7z extraction
; plugins and the extra temporary archive/copy pass. This single-architecture
; payload is prepared by desktop:dist before electron-builder compiles NSIS.
!define APP_BUILD_DIR "${PROJECT_DIR}\release\win-unpacked"
;
; electron-builder's default running-app check launches PowerShell/CIM through
; nsExec without a timeout. Use the bundled native process query instead, and
; require an explicit application exit rather than forcibly stopping a ledger.
!macro customCheckAppRunning
  workbench_check_running:
    nsProcess::_FindProcess "${APP_EXECUTABLE_FILENAME}"
    Pop $R0
    nsProcess::_Unload
    ${If} $R0 == 0
      MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "工程工作台仍在运行。请先保存并退出程序，再点击“重试”继续。" /SD IDCANCEL IDRETRY workbench_check_running
      SetErrorLevel 2
      Quit
    ${ElseIf} $R0 != 603
      MessageBox MB_OK|MB_ICONSTOP "无法确认工程工作台是否已退出（错误码 $R0）。为保护账本，本次安装已停止。请关闭程序后重新运行安装包。" /SD IDOK
      SetErrorLevel 2
      Quit
    ${EndIf}
!macroend
!macro customWelcomePage
  !define MUI_WELCOMEPAGE_TITLE "工程工作台 ${VERSION} 安装向导"
  !define MUI_WELCOMEPAGE_TEXT "此向导将安装工程工作台。$\r$\n$\r$\n下一步可选择程序的永久安装文件夹，例如 D:\EngineeringWorkbench 或 F:\Apps\EngineeringWorkbench。安装器会为应用使用独立文件夹，支持中文或英文路径。$\r$\n$\r$\n安装时会短暂使用 Windows 临时目录释放安装资源；程序最终保存在您选择的位置。$\r$\n$\r$\n现有账本与附件保存在独立用户数据目录，升级及卸载均予以保留。开始前请先退出正在运行的工程工作台。"
  !insertmacro MUI_PAGE_WELCOME
!macroend
