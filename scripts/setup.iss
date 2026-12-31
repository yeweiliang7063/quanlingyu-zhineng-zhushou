; 全领域智能助手 · Inno Setup 安装脚本（按用户安装，无需管理员权限）
; 编译：iscc scripts\setup.iss  （或在 Inno Setup Compiler 打开本文件；打包前先按需运行 build-shell.mjs）
#define MyAppName "全领域智能助手"
#define MyAppVersion "1.0.2"
#define MyAppExeName "全领域智能助手.exe"

[Setup]
AppId={{7C2D6E64-6B4C-4D8B-9B0E-6B5A5D3A8F11}
AppName={#MyAppName}
AppVersion={#MyAppVersion}
AppPublisher={#MyAppName}
DefaultDirName={localappdata}\Programs\{#MyAppName}
DefaultGroupName={#MyAppName}
DisableProgramGroupPage=yes
DisableDirPage=no
PrivilegesRequired=lowest
OutputDir=..\dist
OutputBaseFilename=全领域智能助手-安装包-{#MyAppVersion}
SetupIconFile=..\icon.ico
UninstallDisplayIcon={app}\desktop\{#MyAppExeName}
Compression=lzma2/max
SolidCompression=yes
WizardStyle=modern
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
CloseApplications=yes
RestartApplications=no

[Languages]
Name: "chinesesimplified"; MessagesFile: "compiler:Languages\ChineseSimplified.isl"

[Tasks]
Name: "desktopicon"; Description: "创建桌面快捷方式"; GroupDescription: "附加任务"; Flags: unchecked

[InstallDelete]
Type: filesandordirs; Name: "{app}\builtin\domains\*"

[Files]
Source: "..\desktop\*"; DestDir: "{app}\desktop"; Flags: ignoreversion recursesubdirs createallsubdirs; Excludes: "debug.log"
Source: "..\runtime\*"; DestDir: "{app}\runtime"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "..\builtin\*"; DestDir: "{app}\builtin"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "..\shell\*"; DestDir: "{app}\shell"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "..\web\*"; DestDir: "{app}\web"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "..\tools\*"; DestDir: "{app}\tools"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "..\server.mjs"; DestDir: "{app}"; Flags: ignoreversion
Source: "..\start.ps1"; DestDir: "{app}"; Flags: ignoreversion
Source: "..\package.json"; DestDir: "{app}"; Flags: ignoreversion
Source: "..\test\*"; DestDir: "{app}\test"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "..\test-lib\*"; DestDir: "{app}\test-lib"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "..\README.md"; DestDir: "{app}"; Flags: ignoreversion
Source: "..\LICENSE"; DestDir: "{app}"; Flags: ignoreversion
Source: "..\icon.ico"; DestDir: "{app}"; Flags: ignoreversion
Source: "..\icon.png"; DestDir: "{app}"; Flags: ignoreversion

[Icons]
Name: "{group}\{#MyAppName}"; Filename: "{app}\desktop\{#MyAppExeName}"; WorkingDir: "{app}"
Name: "{group}\卸载 {#MyAppName}"; Filename: "{uninstallexe}"
Name: "{autodesktop}\{#MyAppName}"; Filename: "{app}\desktop\{#MyAppExeName}"; WorkingDir: "{app}"; Tasks: desktopicon

[Run]
Filename: "{app}\runtime\node\node.exe"; Parameters: """{app}\runtime\integrity.mjs"" seal --root ""{app}"""; StatusMsg: "正在建立程序文件保护基线..."; Flags: runhidden waituntilterminated
Filename: "{app}\runtime\node\node.exe"; Parameters: """{app}\runtime\integrity.mjs"" lock --root ""{app}"""; StatusMsg: "正在启用程序目录只读保护..."; Flags: runhidden waituntilterminated
Filename: "{app}\desktop\{#MyAppExeName}"; Description: "启动 {#MyAppName}"; Flags: nowait postinstall skipifsilent

[UninstallDelete]
; 不删除用户数据目录（Electron userData 与工作区 Documents\全领域智能助手工作区），卸载只移除程序文件

[Code]
const
  OpenWithProgId = 'Quanlingyu.ZhinengZhushou.Markdown';
  OpenWithExeName = '全领域智能助手.exe';

procedure RemoveOpenWithEntry(Ext, ProgId, ExeName: String);
begin
  RegDeleteValue(HKEY_CURRENT_USER, 'Software\Classes\' + Ext + '\OpenWithProgids', ProgId);
  RegDeleteValue(HKEY_CURRENT_USER, 'Software\Classes\' + Ext + '\OpenWithList', ExeName);
end;

procedure UnlockOneAppPath(RelPath: String);
var
  ResultCode: Integer;
  Target: String;
begin
  Target := ExpandConstant('{app}\' + RelPath);
  Exec('icacls.exe', '"' + Target + '" /remove:d *S-1-1-0 /T /C /Q', '', SW_HIDE, ewWaitUntilTerminated, ResultCode);
  Exec('icacls.exe', '"' + Target + '" /reset /T /C /Q', '', SW_HIDE, ewWaitUntilTerminated, ResultCode);
end;

procedure UnlockAppDir();
var
  ResultCode: Integer;
  AppDir, NodeExe, IntegrityEntry: String;
begin
  if not DirExists(ExpandConstant('{app}')) then Exit;
  AppDir := ExpandConstant('{app}');
  NodeExe := AppDir + '\runtime\node\node.exe';
  IntegrityEntry := AppDir + '\runtime\integrity.mjs';
  if FileExists(NodeExe) and FileExists(IntegrityEntry) then
    Exec(NodeExe, '"' + IntegrityEntry + '" unlock --root "' + AppDir + '"', AppDir, SW_HIDE, ewWaitUntilTerminated, ResultCode);
  UnlockOneAppPath('.');
  UnlockOneAppPath('runtime');
  UnlockOneAppPath('web');
  UnlockOneAppPath('builtin');
  UnlockOneAppPath('shell');
  UnlockOneAppPath('scripts');
  UnlockOneAppPath('tools');
  UnlockOneAppPath('desktop');
  UnlockOneAppPath('test');
  UnlockOneAppPath('test-lib');
  UnlockOneAppPath('server.mjs');
  UnlockOneAppPath('start.ps1');
  UnlockOneAppPath('package.json');
  UnlockOneAppPath('README.md');
  UnlockOneAppPath('icon.ico');
  UnlockOneAppPath('icon.png');
end;

procedure CurStepChanged(CurStep: TSetupStep);
begin
  if CurStep = ssInstall then UnlockAppDir();
end;

procedure RemoveOpenWithRegistration();
begin
  RegDeleteKeyIncludingSubkeys(HKEY_CURRENT_USER, 'Software\Classes\' + OpenWithProgId);
  RegDeleteKeyIncludingSubkeys(HKEY_CURRENT_USER, 'Software\Classes\Applications\' + OpenWithExeName);
  RemoveOpenWithEntry('.md', OpenWithProgId, OpenWithExeName);
  RemoveOpenWithEntry('.markdown', OpenWithProgId, OpenWithExeName);
  RemoveOpenWithEntry('.mdown', OpenWithProgId, OpenWithExeName);
  RemoveOpenWithEntry('.txt', OpenWithProgId, OpenWithExeName);
end;

procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
begin
  if CurUninstallStep = usUninstall then
  begin
    UnlockAppDir();
    RemoveOpenWithRegistration();
  end;
end;
