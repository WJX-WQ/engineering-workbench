!macro NSIS_HOOK_PREUNINSTALL
  ClearErrors
  ExecWait '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -WindowStyle Hidden -Command "if (Get-Process -Name engineering-workbench -ErrorAction SilentlyContinue) { exit 1 }; exit 0"' $R2
  IfErrors workbench_process_check_failed
  IntCmp $R2 0 workbench_process_stopped workbench_process_running workbench_process_running

workbench_process_check_failed:
  MessageBox MB_ICONSTOP "无法确认工程工作台是否已退出。请关闭所有工程工作台窗口，再重新卸载；账本没有被修改。"
  Quit

workbench_process_running:
  MessageBox MB_ICONSTOP "检测到工程工作台仍在运行。请先关闭所有工程工作台窗口，再重新卸载；账本没有被修改。"
  Quit

workbench_process_stopped:
  Push "$INSTDIR\data"
  Call un.AssertNoReparsePath
  Push "$INSTDIR\data\workbench.sqlite"
  Call un.AssertNoReparsePath
  Push "$INSTDIR\data\uploads"
  Call un.AssertNoReparsePath
  Push "$LOCALAPPDATA\EngineeringWorkbenchRustBeta\SavedData"
  Call un.AssertNoReparsePath
  Push "$LOCALAPPDATA\EngineeringWorkbenchRustBeta\SavedData\workbench.sqlite"
  Call un.AssertNoReparsePath
  Push "$LOCALAPPDATA\EngineeringWorkbenchRustBeta\SavedData\uploads"
  Call un.AssertNoReparsePath
  Push "$APPDATA\EngineeringWorkbenchRustBeta\data"
  Call un.AssertNoReparsePath
  Push "$APPDATA\EngineeringWorkbenchRustBeta\data\workbench.sqlite"
  Call un.AssertNoReparsePath
  Push "$APPDATA\EngineeringWorkbenchRustBeta\data\uploads"
  Call un.AssertNoReparsePath
  IfFileExists "$INSTDIR\data\workbench.sqlite" workbench_has_active_data
  IfFileExists "$INSTDIR\data\uploads\*.*" workbench_has_active_data
  IfFileExists "$LOCALAPPDATA\EngineeringWorkbenchRustBeta\SavedData\workbench.sqlite" workbench_has_saved_data
  IfFileExists "$LOCALAPPDATA\EngineeringWorkbenchRustBeta\SavedData\uploads\*.*" workbench_has_saved_data
  IfFileExists "$APPDATA\EngineeringWorkbenchRustBeta\data\workbench.sqlite" workbench_has_saved_data
  IfFileExists "$APPDATA\EngineeringWorkbenchRustBeta\data\uploads\*.*" workbench_has_saved_data
  Goto workbench_uninstall_data_done

workbench_has_active_data:
  IfSilent workbench_keep_data
  MessageBox MB_YESNO|MB_ICONQUESTION|MB_DEFBUTTON2 "是否删除本机账本和附件？$\r$\n$\r$\n选择“是”将删除安装目录数据、此前保留的数据副本和旧 beta 账本。$\r$\n选择“否”会将当前账本安全保留到：$\r$\n$LOCALAPPDATA\EngineeringWorkbenchRustBeta\SavedData" IDYES workbench_delete_data
  Call un.KeepWorkbenchData
  Goto workbench_uninstall_data_done

workbench_has_saved_data:
  IfSilent workbench_uninstall_data_done
  MessageBox MB_YESNO|MB_ICONQUESTION|MB_DEFBUTTON2 "检测到已保留的工程工作台账本。是否删除本机账本和附件？$\r$\n$\r$\n选择“否”继续保留账本副本，下次安装时自动恢复。" IDYES workbench_delete_data
  Goto workbench_uninstall_data_done

workbench_keep_data:
  Call un.KeepWorkbenchData
  Goto workbench_uninstall_data_done

workbench_delete_data:
  IfFileExists "$INSTDIR\data\*.*" 0 workbench_delete_saved
  ClearErrors
  RMDir /r "$INSTDIR\data"
  IfErrors workbench_delete_failed
workbench_delete_saved:
  IfFileExists "$LOCALAPPDATA\EngineeringWorkbenchRustBeta\SavedData\*.*" 0 workbench_delete_legacy
  ClearErrors
  RMDir /r "$LOCALAPPDATA\EngineeringWorkbenchRustBeta\SavedData"
  IfErrors workbench_delete_failed
workbench_delete_legacy:
  IfFileExists "$APPDATA\EngineeringWorkbenchRustBeta\data\*.*" 0 workbench_uninstall_data_done
  ClearErrors
  RMDir /r "$APPDATA\EngineeringWorkbenchRustBeta\data"
  IfErrors workbench_delete_failed
  Goto workbench_uninstall_data_done

workbench_delete_failed:
  MessageBox MB_ICONSTOP "无法删除所有已保留的数据副本。为避免误删，卸载已停止；请关闭工程工作台后重试。"
  Quit

workbench_uninstall_data_done:
!macroend

Function un.AssertNoReparsePath
  Pop $R0
  System::Call 'kernel32::GetFileAttributesW(w "$R0") i .r1'
  IntCmp $R1 -1 workbench_reparse_clear workbench_reparse_clear workbench_reparse_check
workbench_reparse_check:
  IntOp $R1 $R1 & 0x400
  IntCmp $R1 0 workbench_reparse_clear workbench_reparse_blocked workbench_reparse_blocked
workbench_reparse_blocked:
  MessageBox MB_ICONSTOP "检测到账本路径是符号链接或 junction。为保护目录之外的数据，卸载已停止；请先检查数据目录。"
  Quit
workbench_reparse_clear:
FunctionEnd

Function un.KeepWorkbenchData
  IfFileExists "$INSTDIR\data\*.*" 0 workbench_func_keep_done
  CreateDirectory "$LOCALAPPDATA\EngineeringWorkbenchRustBeta"
  GetTempFileName $R0 "$LOCALAPPDATA\EngineeringWorkbenchRustBeta"
  Delete "$R0"
  StrCpy $R1 "$R0-staging"
  StrCpy $R3 ""
  ClearErrors
  ExecWait '"$SYSDIR\robocopy.exe" "$INSTDIR\data" "$R1" /MIR /XJ /COPY:DAT /R:2 /W:1 /NFL /NDL /NJH /NJS /NP' $R2
  IfErrors workbench_func_keep_copy_failed
  IntCmp $R2 8 workbench_func_keep_copy_failed workbench_func_keep_stage_ready workbench_func_keep_copy_failed

workbench_func_keep_stage_ready:
  ClearErrors
  WriteINIStr "$R1\workbench-retained.ini" "retained" "format" "engineering-workbench-rust-retained-v1"
  WriteINIStr "$R1\workbench-retained.ini" "retained" "identity" "cn.engineering.workbench.rust.beta"
  IfErrors workbench_func_keep_copy_failed
  IfFileExists "$LOCALAPPDATA\EngineeringWorkbenchRustBeta\SavedData\*.*" workbench_func_keep_previous
  ClearErrors
  RMDir "$LOCALAPPDATA\EngineeringWorkbenchRustBeta\SavedData"
  IfErrors workbench_func_keep_copy_failed
  Goto workbench_func_keep_publish

workbench_func_keep_previous:
  StrCpy $R3 "$R0-previous"
  ClearErrors
  Rename "$LOCALAPPDATA\EngineeringWorkbenchRustBeta\SavedData" "$R3"
  IfErrors workbench_func_keep_copy_failed

workbench_func_keep_publish:
  ClearErrors
  Rename "$R1" "$LOCALAPPDATA\EngineeringWorkbenchRustBeta\SavedData"
  IfErrors workbench_func_keep_publish_failed
  Goto workbench_func_keep_done

workbench_func_keep_publish_failed:
  StrCmp $R3 "" workbench_func_keep_copy_failed
  IfFileExists "$R3\*.*" 0 workbench_func_keep_copy_failed
  Rename "$R3" "$LOCALAPPDATA\EngineeringWorkbenchRustBeta\SavedData"
  Goto workbench_func_keep_copy_failed

workbench_func_keep_copy_failed:
  RMDir /r "$R1"
  MessageBox MB_ICONSTOP "无法完整保留账本和附件，卸载已停止。请确认目标磁盘空间充足且可写，然后重新卸载。$\r$\n原安装目录中的数据仍保留。"
  Quit

workbench_func_keep_done:
FunctionEnd
