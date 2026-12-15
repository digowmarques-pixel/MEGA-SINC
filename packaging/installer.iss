; Instalador Windows (Inno Setup 6): ISCC /DAppVersion=1.0.0 packaging\installer.iss
#ifndef AppVersion
  #define AppVersion "1.0.0"
#endif

[Setup]
AppId={{6C1B0E4A-7D52-4E1B-9B8E-4D3A2F1C9A11}
AppName=Mega Sinc
AppVersion={#AppVersion}
AppPublisher=Mega Sinc
DefaultDirName={autopf}\Mega Sinc
DefaultGroupName=Mega Sinc
OutputDir=..\dist
OutputBaseFilename=MegaSinc-Setup-{#AppVersion}
SetupIconFile=icon.ico
UninstallDisplayIcon={app}\MegaSinc.exe
Compression=lzma2
SolidCompression=yes
ArchitecturesInstallIn64BitMode=x64compatible
WizardStyle=modern
ChangesAssociations=yes

[Languages]
Name: "brazilianportuguese"; MessagesFile: "compiler:Languages\BrazilianPortuguese.isl"

[Tasks]
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; GroupDescription: "{cm:AdditionalIcons}"
Name: "premierepanel"; Description: "Instalar o painel do Adobe Premiere Pro"; GroupDescription: "Integrações:"

[Files]
Source: "..\dist\MegaSinc\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

; painel do Premiere Pro (extensão CEP) para o usuário que instala
Source: "..\premiere-panel\*"; DestDir: "{userappdata}\Adobe\CEP\extensions\com.megasinc.premiere"; Flags: ignoreversion recursesubdirs createallsubdirs; Tasks: premierepanel

[Icons]
Name: "{group}\Mega Sinc"; Filename: "{app}\MegaSinc.exe"
Name: "{autodesktop}\Mega Sinc"; Filename: "{app}\MegaSinc.exe"; Tasks: desktopicon

[Registry]
Root: HKA; Subkey: "Software\Classes\.megasinc"; ValueType: string; ValueName: ""; ValueData: "MegaSinc.Project"; Flags: uninsdeletevalue
Root: HKA; Subkey: "Software\Classes\MegaSinc.Project"; ValueType: string; ValueName: ""; ValueData: "Projeto Mega Sinc"; Flags: uninsdeletekey
Root: HKA; Subkey: "Software\Classes\MegaSinc.Project\shell\open\command"; ValueType: string; ValueName: ""; ValueData: """{app}\MegaSinc.exe"" ""%1"""

; permite carregar o painel (extensão não assinada) no Premiere 2019+
Root: HKCU; Subkey: "Software\Adobe\CSXS.9"; ValueType: string; ValueName: "PlayerDebugMode"; ValueData: "1"; Tasks: premierepanel
Root: HKCU; Subkey: "Software\Adobe\CSXS.10"; ValueType: string; ValueName: "PlayerDebugMode"; ValueData: "1"; Tasks: premierepanel
Root: HKCU; Subkey: "Software\Adobe\CSXS.11"; ValueType: string; ValueName: "PlayerDebugMode"; ValueData: "1"; Tasks: premierepanel
Root: HKCU; Subkey: "Software\Adobe\CSXS.12"; ValueType: string; ValueName: "PlayerDebugMode"; ValueData: "1"; Tasks: premierepanel
Root: HKCU; Subkey: "Software\Adobe\CSXS.13"; ValueType: string; ValueName: "PlayerDebugMode"; ValueData: "1"; Tasks: premierepanel
Root: HKCU; Subkey: "Software\Adobe\CSXS.14"; ValueType: string; ValueName: "PlayerDebugMode"; ValueData: "1"; Tasks: premierepanel
Root: HKCU; Subkey: "Software\Adobe\CSXS.15"; ValueType: string; ValueName: "PlayerDebugMode"; ValueData: "1"; Tasks: premierepanel
Root: HKCU; Subkey: "Software\Adobe\CSXS.16"; ValueType: string; ValueName: "PlayerDebugMode"; ValueData: "1"; Tasks: premierepanel

[Run]
; o app abre com a conta de quem usa o computador (não a do administrador que autorizou a
; instalação) e garante o painel do Premiere no perfil certo
Filename: "{app}\MegaSinc.exe"; Parameters: "--ensure-panel"; Description: "{cm:LaunchProgram,Mega Sinc}"; Flags: nowait postinstall skipifsilent; Tasks: premierepanel
Filename: "{app}\MegaSinc.exe"; Description: "{cm:LaunchProgram,Mega Sinc}"; Flags: nowait postinstall skipifsilent; Tasks: not premierepanel
