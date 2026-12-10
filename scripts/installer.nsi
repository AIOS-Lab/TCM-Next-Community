; TCM-Next Community Edition Windows x64 Per-User NSIS Installer
; Build via: makensis /DAPP_VERSION=0.1.0 /DSOURCE_DIR="..." /DOUTPUT_FILE="..." /DLICENSE_FILE="..." scripts/installer.nsi

Unicode true
SetCompressor /SOLID lzma

!include "MUI2.nsh"
!include "FileFunc.nsh"

!ifndef APP_VERSION
  !define APP_VERSION "0.1.0"
!endif

!define APP_NAME "TCM-Next 社区版"
!define APP_ID "TCM-Next-Community"
!define APP_PUBLISHER "AIOS-Lab"
!define APP_URL "https://tcm.prismos.org/"
!define UNINST_REG_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\${APP_ID}"

Name "${APP_NAME} v${APP_VERSION}"
OutFile "${OUTPUT_FILE}"
InstallDir "$LOCALAPPDATA\Programs\${APP_ID}"
InstallDirRegKey HKCU "${UNINST_REG_KEY}" "InstallLocation"
RequestExecutionLevel user

!define MUI_ABORTWARNING
!ifdef ICON_FILE
  !define MUI_ICON "${ICON_FILE}"
  !define MUI_UNICON "${ICON_FILE}"
!endif
!define MUI_WELCOMEPAGE_TITLE "欢迎安装 ${APP_NAME} v${APP_VERSION}"
!define MUI_WELCOMEPAGE_TEXT "TCM-Next 社区版是一款开源多代理协同中医研析工作台。$\r$\n$\r$\n本安装向导采用当前用户目录安装（无需管理员权限），您的个人健康档案与配置将独立保存在 %LOCALAPPDATA%\${APP_ID}\data，后续升级或重装均不会丢失数据。"
!define MUI_FINISHPAGE_TITLE "${APP_NAME} 安装完成"
!define MUI_FINISHPAGE_RUN
!define MUI_FINISHPAGE_RUN_FUNCTION LaunchInstalledApp
!define MUI_FINISHPAGE_RUN_TEXT "立即启动 ${APP_NAME}（独立桌面窗口）"

!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_LICENSE "${LICENSE_FILE}"
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH

!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES

!insertmacro MUI_LANGUAGE "SimpChinese"

Function LaunchInstalledApp
  ExecShell "" "$INSTDIR\launch_installed.vbs"
FunctionEnd

Section "主程序（必选）" SecMain
  SectionIn RO
  SetOutPath "$INSTDIR"

  ; 写入全部便携同源程序文件
  File /r "${SOURCE_DIR}\*.*"

  ; 创建独立数据目录（%LOCALAPPDATA%\TCM-Next-Community\data）
  CreateDirectory "$LOCALAPPDATA\${APP_ID}\data"

  ; 写入无黑框启动脚本（指向独立用户数据目录 + --app-window 独立桌面窗口，关窗自动退出）
  FileOpen $0 "$INSTDIR\launch_installed.vbs" w
  FileWrite $0 'Set fso = CreateObject("Scripting.FileSystemObject")$\r$\n'
  FileWrite $0 'Set sh = CreateObject("WScript.Shell")$\r$\n'
  FileWrite $0 'appDir = fso.GetParentFolderName(WScript.ScriptFullName)$\r$\n'
  FileWrite $0 'dataDir = sh.ExpandEnvironmentStrings("%LOCALAPPDATA%") & "\${APP_ID}\data"$\r$\n'
  FileWrite $0 'cmd = Chr(34) & appDir & "\tcm-next-community.exe" & Chr(34) & " --host 127.0.0.1 --port 18000 --app-window --data-dir " & Chr(34) & dataDir & Chr(34)$\r$\n'
  FileWrite $0 'sh.CurrentDirectory = appDir$\r$\n'
  FileWrite $0 'sh.Run cmd, 0, False$\r$\n'
  FileClose $0

  ; 写入安装版批处理启动脚本（便于排障）
  FileOpen $0 "$INSTDIR\start_installed.bat" w
  FileWrite $0 '@echo off$\r$\n'
  FileWrite $0 'cd /d "%~dp0"$\r$\n'
  FileWrite $0 '"%~dp0tcm-next-community.exe" --host 127.0.0.1 --port 18000 --app-window --data-dir "%LOCALAPPDATA%\${APP_ID}\data" %*$\r$\n'
  FileWrite $0 'if errorlevel 1 pause$\r$\n'
  FileClose $0

  ; 创建桌面快捷方式与开始菜单快捷方式
  CreateDirectory "$SMPROGRAMS\${APP_NAME}"
  CreateShortCut "$DESKTOP\${APP_NAME}.lnk" "$SYSDIR\wscript.exe" '"$INSTDIR\launch_installed.vbs"' "$INSTDIR\tcm-next.ico" 0
  CreateShortCut "$SMPROGRAMS\${APP_NAME}\${APP_NAME}.lnk" "$SYSDIR\wscript.exe" '"$INSTDIR\launch_installed.vbs"' "$INSTDIR\tcm-next.ico" 0
  CreateShortCut "$SMPROGRAMS\${APP_NAME}\启动（带日志窗口）.lnk" "$INSTDIR\start_installed.bat" "" "$INSTDIR\tcm-next.ico" 0
  CreateShortCut "$SMPROGRAMS\${APP_NAME}\卸载 ${APP_NAME}.lnk" "$INSTDIR\Uninstall.exe"

  ; 写入卸载程序与系统「应用和功能」注册表
  WriteUninstaller "$INSTDIR\Uninstall.exe"
  ${GetSize} "$INSTDIR" "/S=0K" $0 $1 $2
  IntFmt $0 "0x%08X" $0
  WriteRegStr HKCU "${UNINST_REG_KEY}" "DisplayName" "${APP_NAME}"
  WriteRegStr HKCU "${UNINST_REG_KEY}" "DisplayVersion" "${APP_VERSION}"
  WriteRegStr HKCU "${UNINST_REG_KEY}" "Publisher" "${APP_PUBLISHER}"
  WriteRegStr HKCU "${UNINST_REG_KEY}" "URLInfoAbout" "${APP_URL}"
  WriteRegStr HKCU "${UNINST_REG_KEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${UNINST_REG_KEY}" "DisplayIcon" "$INSTDIR\tcm-next.ico"
  WriteRegStr HKCU "${UNINST_REG_KEY}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  WriteRegDWORD HKCU "${UNINST_REG_KEY}" "NoModify" 1
  WriteRegDWORD HKCU "${UNINST_REG_KEY}" "NoRepair" 1
  WriteRegDWORD HKCU "${UNINST_REG_KEY}" "EstimatedSize" "$0"
SectionEnd

Section "Uninstall"
  ; 删除快捷方式与程序文件
  Delete "$DESKTOP\${APP_NAME}.lnk"
  RMDir /r "$SMPROGRAMS\${APP_NAME}"
  RMDir /r "$INSTDIR"
  DeleteRegKey HKCU "${UNINST_REG_KEY}"

  ; 默认保留健康档案与配置，仅在用户明确确认时删除
  IfFileExists "$LOCALAPPDATA\${APP_ID}\data\*.*" 0 done_data
    MessageBox MB_YESNO|MB_ICONQUESTION|MB_DEFBUTTON2 "是否同时删除本机健康档案与配置文件（%LOCALAPPDATA%\${APP_ID}\data）？$\r$\n$\r$\n选择「否」（推荐）将保留您的健康档案，方便日后重装恢复。" IDYES delete_data IDNO done_data
  delete_data:
    RMDir /r "$LOCALAPPDATA\${APP_ID}"
  done_data:
SectionEnd
