; The per-user Windows installer (K17, K18, K19, K21, K23, K38): Inno Setup
; installs the bundle under %LOCALAPPDATA%\Programs\urx-cli and nowhere else,
; holding the installation's gate exclusively from before the first change
; until it ends. scripts/build-windows-installer.mjs compiles this script with
; the Inno Setup version build-inputs.json records and defines AppVersion,
; ManifestDigest (the SHA-256 of the bundle's release-manifest.json),
; BundleDir, OwnedFiles (a generated [Code] include that lists each file of
; the bundle with its SHA-256) and InnoVersion (the recorded version, encoded
; as ISPP's Ver is, without its build number).
;
; - Before any change, the state record beside the gate says `installing`,
;   so a failed or interrupted installation leaves the CLI unable to start
;   until this same installer runs again (K19). The record notes that the
;   bin folder is going onto the user's PATH before it is put there, and
;   whether the user had no PATH value, which setup then creates.
; - After the files are in place, each is checked against the bundle's
;   manifest, the bin folder is added to the user's PATH unless an
;   equivalent entry is there, and only then does the record say `complete`.
; - The bin folder goes after the last entry of the user's PATH, and before
;   a separator the value ends with. The removal takes that entry off with
;   one separator beside it. Every other character of the value stays as it
;   is either time, and the value keeps its type. A removal that leaves
;   nothing in a value setup created deletes the value.
; - Setup closes and restarts nothing: a running urx holds the gate, so the
;   installer stops instead (CloseApplications=no, RestartApplications=no).
; - A folder at the installation root without this installer's state record
;   is left as it is, empty or not, and so is anything at the root that is
;   not a folder. Where Windows cannot tell whether a file, the record or the
;   user's PATH is there, nothing is changed.
; - The uninstaller says `removing` only once the removal starts, after
;   checking that Windows lets it delete every installed file and folder (it
;   stops before any change when one is held open or not this user's to
;   delete), and deletes the state record only when every installed file and
;   the PATH entry it added are gone, after removing the installed folders
;   left empty; otherwise the record stays `removing` for setup to repair,
;   since Inno Setup deletes the uninstaller and its Apps & features entry
;   either way. Without a state record it changes nothing, since it cannot
;   tell which PATH entry is this installer's.

#ifndef AppVersion
  #error Build this installer with scripts/build-windows-installer.mjs
#endif
#ifndef InnoVersion
  #error Build this installer with scripts/build-windows-installer.mjs
#endif
#if (Ver >> 8) != Int(InnoVersion)
  #error This installer is compiled only with the Inno Setup version build-inputs.json records
#endif

; The folder under the installation that holds the uninstaller and its data.
#define UninstallDir "maintenance"

[Setup]
AppId={{82FB2C8C-93B5-4D19-B571-BA7D919DD95F}
AppName=urx-cli
AppVersion={#AppVersion}
AppVerName=urx-cli {#AppVersion}
AppPublisher=semnil
AppPublisherURL=https://github.com/semnil/urx-cli
DefaultDirName={localappdata}\Programs\urx-cli
UsePreviousAppDir=no
DisableDirPage=yes
DisableProgramGroupPage=yes
DisableReadyPage=no
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
CloseApplications=no
RestartApplications=no
ChangesEnvironment=yes
UninstallFilesDir={app}\{#UninstallDir}
UninstallDisplayName=urx-cli
OutputBaseFilename=urx-cli-{#AppVersion}-win-x64-setup
Compression=lzma2
SolidCompression=yes
WizardStyle=modern
SetupLogging=yes

[Files]
Source: "{#BundleDir}\*"; DestDir: "{app}"; Flags: recursesubdirs ignoreversion uninsremovereadonly

[Code]
{ FILE_ATTRIBUTE_DIRECTORY and FILE_ATTRIBUTE_REPARSE_POINT are Inno Setup's
  own. The rest carry a prefix so that none meets a name Inno Setup defines. }
const
  WIN32_GENERIC_READ = $80000000;
  WIN32_GENERIC_WRITE = $40000000;
  WIN32_DELETE = $00010000;
  WIN32_FILE_SHARE_READ_WRITE_DELETE = 7;
  WIN32_CREATE_ALWAYS = 2;
  WIN32_OPEN_EXISTING = 3;
  WIN32_OPEN_ALWAYS = 4;
  WIN32_FILE_FLAG_OPEN_REPARSE_POINT = $00200000;
  WIN32_FILE_FLAG_BACKUP_SEMANTICS = $02000000;
  WIN32_INVALID_FILE_ATTRIBUTES = $FFFFFFFF;
  WIN32_ERROR_SHARING_VIOLATION = 32;
  WIN32_MOVEFILE_REPLACE_EXISTING = 1;
  WIN32_MOVEFILE_WRITE_THROUGH = 8;
  WIN32_ERROR_FILE_NOT_FOUND = 2;
  WIN32_ERROR_PATH_NOT_FOUND = 3;
  WIN32_HKEY_CURRENT_USER = -2147483647;
  WIN32_KEY_QUERY_VALUE = 1;
  WIN32_REG_SZ = 1;
  PRODUCT_MARK = '"product":"urx-cli","format":1,';

type
  TFileInformation = record
    Attributes: DWORD;
    CreationLow, CreationHigh, AccessLow, AccessHigh, WriteLow, WriteHigh: DWORD;
    VolumeSerial: DWORD;
    SizeHigh, SizeLow: DWORD;
    Links: DWORD;
    IndexHigh, IndexLow: DWORD;
  end;

{ Handles and pointers are pointer-sized (NativeInt, NativeUInt), so these
  declarations hold for a 32-bit and a 64-bit Setup alike. A handle is signed
  here so that INVALID_HANDLE_VALUE reads as -1, and so is HKEY_CURRENT_USER,
  which Windows defines as a sign-extended $80000001. A Windows BOOL result is
  read as Boolean, as Inno Setup's own examples do, so it combines with
  Pascal Script's Boolean; a registry call's LONG result is an Integer. }
function Win32CreateFile(Name: String; Access, Share: DWORD; Security: NativeUInt; Disposition, Flags: DWORD; Template: NativeInt): NativeInt;
  external 'CreateFileW@kernel32.dll stdcall';
function Win32CloseHandle(Handle: NativeInt): Boolean;
  external 'CloseHandle@kernel32.dll stdcall';
function Win32GetFileInformationByHandle(Handle: NativeInt; var Information: TFileInformation): Boolean;
  external 'GetFileInformationByHandle@kernel32.dll stdcall';
function Win32GetFileAttributes(Name: String): DWORD;
  external 'GetFileAttributesW@kernel32.dll stdcall';
function Win32WriteFile(Handle: NativeInt; const Buffer: AnsiString; Count: DWORD; var Written: DWORD; Overlapped: NativeUInt): Boolean;
  external 'WriteFile@kernel32.dll stdcall';
function Win32FlushFileBuffers(Handle: NativeInt): Boolean;
  external 'FlushFileBuffers@kernel32.dll stdcall';
function Win32MoveFileEx(Existing, Replacement: String; Flags: DWORD): Boolean;
  external 'MoveFileExW@kernel32.dll stdcall';
function Win32ExpandEnvironmentStrings(Source: String; Destination: String; Size: DWORD): DWORD;
  external 'ExpandEnvironmentStringsW@kernel32.dll stdcall';
function Win32RegOpenKeyEx(Key: NativeInt; SubKey: String; Options, Desired: DWORD; var Opened: NativeInt): Integer;
  external 'RegOpenKeyExW@advapi32.dll stdcall';
function Win32RegQueryValueEx(Key: NativeInt; Name: String; Reserved: NativeUInt; var ValueType: DWORD; Data: NativeUInt; var Size: DWORD): Integer;
  external 'RegQueryValueExW@advapi32.dll stdcall';
function Win32RegCloseKey(Key: NativeInt): Integer;
  external 'RegCloseKey@advapi32.dll stdcall';

#include OwnedFiles

var
  GateHandle: NativeInt;
  GateHeld: Boolean;
  PathAdded: Boolean;
  PathCreated: Boolean;
  InstallFailed: Boolean;

function IsInvalidHandle(Handle: NativeInt): Boolean;
begin
  Result := (Handle = 0) or (Handle = -1);
end;

function MaintenanceDir: String;
begin
  Result := ExpandConstant('{localappdata}\urx-cli-maintenance');
end;

function GatePath: String;
begin
  Result := MaintenanceDir + '\gate.lock';
end;

function StatePath: String;
begin
  Result := MaintenanceDir + '\state.json';
end;

{ The one installation folder (K18), whatever /DIR or a /LOADINF file says. }
function FixedAppDir: String;
begin
  Result := ExpandConstant('{localappdata}\Programs\urx-cli');
end;

function WithoutTrailingBackslash(Value: String): String;
begin
  Result := Value;
  while (Length(Result) > 3) and (Result[Length(Result)] = '\') do
    SetLength(Result, Length(Result) - 1);
end;

function SameFolder(A, B: String): Boolean;
begin
  Result := CompareText(WithoutTrailingBackslash(A), WithoutTrailingBackslash(B)) = 0;
end;

{ A folder that is not a link or another reparse point. }
function IsPlainDirectory(Path: String): Boolean;
var
  Attributes: DWORD;
begin
  Attributes := Win32GetFileAttributes(Path);
  Result := (Attributes <> WIN32_INVALID_FILE_ATTRIBUTES) and ((Attributes and FILE_ATTRIBUTE_DIRECTORY) <> 0)
    and ((Attributes and FILE_ATTRIBUTE_REPARSE_POINT) = 0);
end;

{ Whether something is at `Path` (Found), or that nothing is: False only
  when Windows cannot tell, which every caller takes as a reason to stop. }
function PathPresence(Path: String; var Found: Boolean): Boolean;
var
  Error: Integer;
begin
  Result := True;
  Found := Win32GetFileAttributes(Path) <> WIN32_INVALID_FILE_ATTRIBUTES;
  if Found then
    Exit;
  Error := DLLGetLastError;
  Result := (Error = WIN32_ERROR_FILE_NOT_FOUND) or (Error = WIN32_ERROR_PATH_NOT_FOUND);
end;

{ Takes the installation's gate exclusively (K21, K23): its folder is created
  when missing, its empty file is created when missing and kept afterwards.
  A gate held by a running urx or another setup is busy, and nothing waits
  for it. A call while the gate is held reuses that hold. }
function AcquireGate(var Problem: String): Boolean;
var
  Handle: NativeInt;
  Information: TFileInformation;
  Error: Integer;
begin
  Result := GateHeld;
  if GateHeld then
    Exit;
  if not DirExists(MaintenanceDir) and not CreateDir(MaintenanceDir) then
  begin
    Problem := 'The folder ' + MaintenanceDir + ' could not be created.';
    Exit;
  end;
  if not IsPlainDirectory(MaintenanceDir) then
  begin
    Problem := MaintenanceDir + ' is not a plain folder, so it is left as it is.';
    Exit;
  end;
  Handle := Win32CreateFile(GatePath, WIN32_GENERIC_READ, 0, 0, WIN32_OPEN_ALWAYS, WIN32_FILE_FLAG_OPEN_REPARSE_POINT, 0);
  if IsInvalidHandle(Handle) then
  begin
    Error := DLLGetLastError;
    if Error = WIN32_ERROR_SHARING_VIOLATION then
      Problem := 'urx is running, or another urx-cli setup is. Close it, then run this setup again.'
    else
      Problem := 'The installation gate ' + GatePath + ' could not be opened (Windows error ' + IntToStr(Error) + ').';
    Exit;
  end;
  if not Win32GetFileInformationByHandle(Handle, Information)
    or ((Information.Attributes and (FILE_ATTRIBUTE_DIRECTORY or FILE_ATTRIBUTE_REPARSE_POINT)) <> 0)
    or (Information.SizeHigh <> 0) or (Information.SizeLow <> 0) then
  begin
    Win32CloseHandle(Handle);
    Problem := 'The installation gate ' + GatePath + ' is not an empty file, so it is left as it is.';
    Exit;
  end;
  GateHandle := Handle;
  GateHeld := True;
  Result := True;
end;

procedure ReleaseGate;
begin
  if GateHeld then
  begin
    Win32CloseHandle(GateHandle);
    GateHeld := False;
  end;
end;

{ The state record (K38), in the one form this installer writes. }
function StateText(Phase: String): AnsiString;
var
  Added, Created: String;
begin
  if PathAdded then
    Added := 'true'
  else
    Added := 'false';
  if PathCreated then
    Created := 'true'
  else
    Created := 'false';
  Result := '{' + PRODUCT_MARK + '"phase":"' + Phase + '","release":"{#AppVersion}","manifest":"{#ManifestDigest}","pathAdded":' + Added + ',"pathCreated":' + Created + '}' + #10;
end;

{ Replaces the state record: a temporary sibling is written and flushed,
  then moved over the record with write-through. Only a holder of the gate
  writes it. }
function WriteState(Phase: String; var Problem: String): Boolean;
var
  Temporary: String;
  Handle: NativeInt;
  Text: AnsiString;
  Written: DWORD;
begin
  Result := False;
  Temporary := StatePath + '.tmp';
  Text := StateText(Phase);
  Handle := Win32CreateFile(Temporary, WIN32_GENERIC_WRITE, 0, 0, WIN32_CREATE_ALWAYS, WIN32_FILE_FLAG_OPEN_REPARSE_POINT, 0);
  if IsInvalidHandle(Handle) then
  begin
    Problem := 'The installation state could not be written (Windows error ' + IntToStr(DLLGetLastError) + ').';
    Exit;
  end;
  try
    if not Win32WriteFile(Handle, Text, Length(Text), Written, 0) or (Written <> Length(Text)) or not Win32FlushFileBuffers(Handle) then
    begin
      Problem := 'The installation state could not be written (Windows error ' + IntToStr(DLLGetLastError) + ').';
      Exit;
    end;
  finally
    Win32CloseHandle(Handle);
  end;
  if not Win32MoveFileEx(Temporary, StatePath, WIN32_MOVEFILE_REPLACE_EXISTING or WIN32_MOVEFILE_WRITE_THROUGH) then
  begin
    Problem := 'The installation state could not be replaced (Windows error ' + IntToStr(DLLGetLastError) + ').';
    Exit;
  end;
  Result := True;
end;

{ Removes `Prefix` from the start of `Rest`, when `Rest` starts with it. }
function TakePrefix(var Rest: String; Prefix: String): Boolean;
begin
  Result := Copy(Rest, 1, Length(Prefix)) = Prefix;
  if Result then
    Delete(Rest, 1, Length(Prefix));
end;

{ Takes what comes before `Stop` from `Rest` into `Value`, and `Stop` with it. }
function TakeUntil(var Rest: String; Stop: String; var Value: String): Boolean;
var
  At: Integer;
begin
  At := Pos(Stop, Rest);
  Result := At > 0;
  if Result then
  begin
    Value := Copy(Rest, 1, At - 1);
    Delete(Rest, 1, At - 1 + Length(Stop));
  end;
end;

{ A release as the build lets one through: letters, digits, '.', '+' and '-'. }
function IsReleaseText(Value: String): Boolean;
var
  Index: Integer;
  C: Char;
begin
  Result := Value <> '';
  for Index := 1 to Length(Value) do
  begin
    C := Value[Index];
    if not (((C >= '0') and (C <= '9')) or ((C >= 'a') and (C <= 'z')) or ((C >= 'A') and (C <= 'Z')) or (C = '.') or (C = '+') or (C = '-')) then
    begin
      Result := False;
      Exit;
    end;
  end;
end;

function IsLowerHex64(Value: String): Boolean;
var
  Index: Integer;
begin
  Result := Length(Value) = 64;
  if not Result then
    Exit;
  for Index := 1 to 64 do
    if not (((Value[Index] >= '0') and (Value[Index] <= '9')) or ((Value[Index] >= 'a') and (Value[Index] <= 'f'))) then
    begin
      Result := False;
      Exit;
    end;
end;

{ The state record, when there is one in exactly the form this installer
  writes, or in that form without pathCreated, which says that setup did not
  create the PATH value, with a phase it writes; its pathAdded goes into
  `Added` and its pathCreated into `Created`. A record saying that setup
  created the value without adding the entry is not one. }
function ReadOwnState(var Phase: String; var Added, Created: Boolean): Boolean;
var
  Raw: AnsiString;
  Rest, Release, Manifest: String;
begin
  Result := False;
  if not LoadStringFromFile(StatePath, Raw) then
    Exit;
  Rest := Raw;
  if not TakePrefix(Rest, '{' + PRODUCT_MARK + '"phase":"') then
    Exit;
  if not TakeUntil(Rest, '","release":"', Phase) then
    Exit;
  if (Phase <> 'installing') and (Phase <> 'complete') and (Phase <> 'removing') then
    Exit;
  if not TakeUntil(Rest, '","manifest":"', Release) or not IsReleaseText(Release) then
    Exit;
  if not TakeUntil(Rest, '","pathAdded":', Manifest) or not IsLowerHex64(Manifest) then
    Exit;
  if Rest = 'true,"pathCreated":true}' + #10 then
  begin
    Added := True;
    Created := True;
  end
  else if (Rest = 'true,"pathCreated":false}' + #10) or (Rest = 'true}' + #10) then
  begin
    Added := True;
    Created := False;
  end
  else if (Rest = 'false,"pathCreated":false}' + #10) or (Rest = 'false}' + #10) then
  begin
    Added := False;
    Created := False;
  end
  else
    Exit;
  Result := True;
end;

{ What is at the state record's place: 0 nothing, 1 a record this installer
  reads as its own, 2 anything else, or something Windows cannot tell, which
  is left alone. }
function StateKind(var Phase: String; var Added, Created: Boolean): Integer;
var
  Found: Boolean;
begin
  if not PathPresence(StatePath, Found) then
    Result := 2
  else if not Found then
    Result := 0
  else if ReadOwnState(Phase, Added, Created) then
    Result := 1
  else
    Result := 2;
end;

function ExpandVariables(Value: String): String;
var
  Size: DWORD;
begin
  Result := Value;
  Size := Win32ExpandEnvironmentStrings(Value, '', 0);
  if Size = 0 then
    Exit;
  SetLength(Result, Size);
  Size := Win32ExpandEnvironmentStrings(Value, Result, Size);
  if Size = 0 then
  begin
    Result := Value;
    Exit;
  end;
  SetLength(Result, Size - 1);
end;

{ Whether the current user has a PATH value (Found), or that there is none:
  False when Windows cannot tell, with the Windows error in `Problem`. `Plain`
  says that the value there is a plain string, not an expandable one. }
function UserPathPresence(var Found, Plain: Boolean; var Problem: String): Boolean;
var
  Key: NativeInt;
  Opened, Queried: Integer;
  ValueType, Size: DWORD;
begin
  Result := False;
  Found := False;
  Plain := False;
  Key := 0;
  Opened := Win32RegOpenKeyEx(WIN32_HKEY_CURRENT_USER, 'Environment', 0, WIN32_KEY_QUERY_VALUE, Key);
  if Opened = WIN32_ERROR_FILE_NOT_FOUND then
  begin
    Result := True;
    Exit;
  end;
  if Opened <> 0 then
  begin
    Problem := 'Your PATH could not be read (Windows error ' + IntToStr(Opened) + '), so it is left as it is.';
    Exit;
  end;
  try
    ValueType := 0;
    Size := 0;
    Queried := Win32RegQueryValueEx(Key, 'Path', 0, ValueType, 0, Size);
  finally
    Win32RegCloseKey(Key);
  end;
  if Queried = WIN32_ERROR_FILE_NOT_FOUND then
    Result := True
  else if Queried = 0 then
  begin
    Found := True;
    Plain := ValueType = WIN32_REG_SZ;
    Result := True;
  end
  else
    Problem := 'Your PATH could not be read (Windows error ' + IntToStr(Queried) + '), so it is left as it is.';
end;

{ The current user's PATH as the registry holds it, unexpanded: empty when
  Windows says there is none, and a failure when it cannot tell or the value
  cannot be read. `Found` says that there is a value, and `Plain` that it is
  a plain string. }
function ReadUserPath(var Value: String; var Found, Plain: Boolean; var Problem: String): Boolean;
begin
  Value := '';
  Result := UserPathPresence(Found, Plain, Problem);
  if not Result or not Found then
    Exit;
  if not RegQueryStringValue(HKCU, 'Environment', 'Path', Value) then
  begin
    Problem := 'Your PATH could not be read, so it is left as it is.';
    Result := False;
  end;
end;

{ Writes the current user's PATH with the type its value had: a plain string
  stays one, and an expandable string, or a value that was not there, is
  written as an expandable string. }
function WriteUserPath(Value: String; Plain: Boolean): Boolean;
begin
  if Plain then
    Result := RegWriteStringValue(HKCU, 'Environment', 'Path', Value)
  else
    Result := RegWriteExpandStringValue(HKCU, 'Environment', 'Path', Value);
end;

{ Whether one entry of `PathValue` names `Folder`, after its variables are
  expanded and a trailing backslash is dropped. }
function PathHasEntry(PathValue, Folder: String): Boolean;
var
  Rest, Entry: String;
  At: Integer;
begin
  Result := False;
  Rest := PathValue;
  while Rest <> '' do
  begin
    At := Pos(';', Rest);
    if At = 0 then
    begin
      Entry := Rest;
      Rest := '';
    end
    else
    begin
      Entry := Copy(Rest, 1, At - 1);
      Delete(Rest, 1, At);
    end;
    Entry := Trim(Entry);
    if (Entry <> '') and SameFolder(ExpandVariables(Entry), Folder) then
    begin
      Result := True;
      Exit;
    end;
  end;
end;

{ Adds the bundle's bin folder to the current user's PATH unless an
  equivalent entry is there (K18): after the last entry, and before a
  separator the value ends with, which stays last. Every other character of
  the value is kept, and its type. The machine PATH is not touched. Before
  the PATH changes, the state record notes that the entry is this
  installer's, and whether there was no value, so an interrupted setup or a
  removal later takes the entry out again, and with it a value setup
  created. }
function RegisterPath(var Problem: String): Boolean;
var
  Current, Bin: String;
  Found, Plain: Boolean;
begin
  Result := False;
  Bin := ExpandConstant('{app}\bin');
  if not ReadUserPath(Current, Found, Plain, Problem) then
    Exit;
  if PathHasEntry(Current, Bin) then
  begin
    Result := True;
    Exit;
  end;
  PathAdded := True;
  PathCreated := not Found;
  if not WriteState('installing', Problem) then
    Exit;
  if Current = '' then
    Current := Bin
  else if Current[Length(Current)] = ';' then
    Current := Current + Bin + ';'
  else
    Current := Current + ';' + Bin;
  if not WriteUserPath(Current, Plain) then
  begin
    Problem := 'The bin folder could not be added to your PATH.';
    Exit;
  end;
  Result := True;
end;

{ Removes the entries this installer added, the bin folder exactly as it
  wrote it, each with one separator beside it: the one after it, or for the
  last entry the one before it. Every other character of the value is kept,
  and its type. When that leaves nothing in a value setup created, the value
  is deleted. }
function UnregisterPath(var Problem: String): Boolean;
var
  Current, Kept, Bin: String;
  Start, Stop: Integer;
  Found, Plain, Written: Boolean;
begin
  Result := False;
  Bin := ExpandConstant('{app}\bin');
  if not ReadUserPath(Current, Found, Plain, Problem) then
    Exit;
  Kept := Current;
  Start := 1;
  while Start <= Length(Kept) do
  begin
    // The entry at Start ends before Stop, at a separator or the end of the value.
    Stop := Start;
    while (Stop <= Length(Kept)) and (Kept[Stop] <> ';') do
      Stop := Stop + 1;
    if CompareText(Trim(Copy(Kept, Start, Stop - Start)), Bin) <> 0 then
      Start := Stop + 1
    else if Stop <= Length(Kept) then
      Delete(Kept, Start, Stop - Start + 1)
    else if Start > 1 then
      Delete(Kept, Start - 1, Stop - Start + 1)
    else
      Kept := '';
  end;
  if Kept = Current then
    Written := True
  else if (Kept = '') and PathCreated then
    Written := RegDeleteValue(HKCU, 'Environment', 'Path')
  else
    Written := WriteUserPath(Kept, Plain);
  if not Written then
  begin
    Problem := 'The bin folder could not be taken off your PATH.';
    Exit;
  end;
  Result := True;
end;

{ Every file of the bundle is in place with the SHA-256 it was built with,
  the release manifest included. }
function VerifyOwnedFiles(var Problem: String): Boolean;
var
  Paths, Hashes: TArrayOfString;
  Index: Integer;
  Path: String;
begin
  Result := False;
  LoadOwnedFiles(Paths, Hashes);
  for Index := 0 to GetArrayLength(Paths) - 1 do
  begin
    Path := ExpandConstant('{app}\') + Paths[Index];
    try
      if not FileExists(Path) or (CompareText(GetSHA256OfFile(Path), Hashes[Index]) <> 0) then
      begin
        Problem := Paths[Index] + ' is not as it was built.';
        Exit;
      end;
    except
      Problem := Paths[Index] + ' could not be read.';
      Exit;
    end;
  end;
  Result := True;
end;

{ The files of the bundle that are still there after a removal, and those
  Windows cannot tell about, which count as still there. }
function RemainingOwnedFiles: String;
var
  Paths, Hashes: TArrayOfString;
  Index: Integer;
  Found: Boolean;
  Entry: String;
begin
  Result := '';
  LoadOwnedFiles(Paths, Hashes);
  for Index := 0 to GetArrayLength(Paths) - 1 do
  begin
    Entry := '';
    if not PathPresence(ExpandConstant('{app}\') + Paths[Index], Found) then
      Entry := Paths[Index] + ' (Windows could not tell whether it is there)'
    else if Found then
      Entry := Paths[Index];
    if Entry <> '' then
    begin
      if Result <> '' then
        Result := Result + ', ';
      Result := Result + Entry;
    end;
  end;
end;

function PathDepth(Path: String): Integer;
var
  Index: Integer;
begin
  Result := 0;
  for Index := 1 to Length(Path) do
    if Path[Index] = '\' then
      Result := Result + 1;
end;

{ The folders of the bundle, relative to the installation folder, each once
  and the deepest first. }
function OwnedFolders: TArrayOfString;
var
  Paths, Hashes, Found: TArrayOfString;
  Index, Inner, Count, Depth, Deepest, Next: Integer;
  Folder: String;
  Known: Boolean;
begin
  LoadOwnedFiles(Paths, Hashes);
  Count := 0;
  Deepest := 0;
  for Index := 0 to GetArrayLength(Paths) - 1 do
  begin
    Folder := ExtractFileDir(Paths[Index]);
    while Folder <> '' do
    begin
      Known := False;
      for Inner := 0 to Count - 1 do
        if CompareText(Found[Inner], Folder) = 0 then
        begin
          Known := True;
          Break;
        end;
      // A folder is listed with every folder it is in, so a known one ends the walk.
      if Known then
        Break;
      SetArrayLength(Found, Count + 1);
      Found[Count] := Folder;
      Count := Count + 1;
      if PathDepth(Folder) > Deepest then
        Deepest := PathDepth(Folder);
      Folder := ExtractFileDir(Folder);
    end;
  end;
  SetArrayLength(Result, Count);
  Next := 0;
  for Depth := Deepest downto 0 do
    for Index := 0 to Count - 1 do
      if PathDepth(Found[Index]) = Depth then
      begin
        Result[Next] := Found[Index];
        Next := Next + 1;
      end;
end;

{ Adds `Entry` to the comma-separated `List`. }
procedure AddEntry(var List: String; Entry: String);
begin
  if List <> '' then
    List := List + ', ';
  List := List + Entry;
end;

{ Names `Name` (shown as `Shown`) in `List` when Windows refuses to open it
  for deletion: something holds it open without letting it be deleted (a
  program running from it, a file open in an editor, a command prompt in a
  folder), or this user may not delete it. Something already gone is not
  named. }
procedure CheckDeletable(Name, Shown: String; Folder: Boolean; var List: String);
var
  Handle: NativeInt;
  Flags: DWORD;
  Error: Integer;
begin
  Flags := WIN32_FILE_FLAG_OPEN_REPARSE_POINT;
  if Folder then
    Flags := Flags or WIN32_FILE_FLAG_BACKUP_SEMANTICS;
  Handle := Win32CreateFile(Name, WIN32_DELETE, WIN32_FILE_SHARE_READ_WRITE_DELETE, 0, WIN32_OPEN_EXISTING, Flags, 0);
  if not IsInvalidHandle(Handle) then
  begin
    Win32CloseHandle(Handle);
    Exit;
  end;
  Error := DLLGetLastError;
  if (Error <> WIN32_ERROR_FILE_NOT_FOUND) and (Error <> WIN32_ERROR_PATH_NOT_FOUND) then
    AddEntry(List, Shown + ' (Windows error ' + IntToStr(Error) + ')');
end;

{ The installed files and folders, the uninstaller's folder and the
  installation folder included, that the removal could not delete as things
  are: Inno Setup deletes this uninstaller and its Apps & features entry
  whether or not every file goes, so the removal starts only when none is
  named. }
function UndeletableOwned: String;
var
  Paths, Hashes, Folders: TArrayOfString;
  Index: Integer;
begin
  Result := '';
  LoadOwnedFiles(Paths, Hashes);
  for Index := 0 to GetArrayLength(Paths) - 1 do
    CheckDeletable(ExpandConstant('{app}\') + Paths[Index], Paths[Index], False, Result);
  Folders := OwnedFolders;
  for Index := 0 to GetArrayLength(Folders) - 1 do
    CheckDeletable(ExpandConstant('{app}\') + Folders[Index], Folders[Index] + '\', True, Result);
  CheckDeletable(ExpandConstant('{app}\{#UninstallDir}'), '{#UninstallDir}\', True, Result);
  CheckDeletable(ExpandConstant('{app}'), ExpandConstant('{app}'), True, Result);
end;

{ Removes `Path` when it is an empty plain folder. }
procedure RemoveEmptyFolder(Path: String);
begin
  if IsPlainDirectory(Path) then
    RemoveDir(Path);
end;

{ Removes the bundle's folders, the uninstaller's folder and then the
  installation folder, each only when it is an empty plain folder. Inno
  Setup removes only the folders the installation that registered this
  uninstaller created, so after setup ran over what a stopped removal left,
  the folders already there are removed here. A folder with anything else in
  it stays, with what is in it. }
procedure RemoveEmptyOwnedFolders;
var
  Folders: TArrayOfString;
  Index: Integer;
begin
  Folders := OwnedFolders;
  for Index := 0 to GetArrayLength(Folders) - 1 do
    RemoveEmptyFolder(ExpandConstant('{app}\') + Folders[Index]);
  RemoveEmptyFolder(ExpandConstant('{app}\{#UninstallDir}'));
  RemoveEmptyFolder(ExpandConstant('{app}'));
end;

procedure FailInstall(Problem: String);
begin
  InstallFailed := True;
  Log('urx-cli: ' + Problem);
  SuppressibleMsgBox('urx-cli is not installed completely: ' + Problem + #13#10 + 'urx stays unavailable until this setup runs again and completes.', mbCriticalError, MB_OK, IDOK);
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
var
  Problem, Phase: String;
  Own, Added, Created, AppFound: Boolean;
  App: String;
  Kind: Integer;
begin
  Result := '';
  Added := False;
  Created := False;
  App := ExpandConstant('{app}');
  if not SameFolder(App, FixedAppDir) then
  begin
    Result := 'urx-cli installs only into ' + FixedAppDir + ', not ' + App + '.';
    Exit;
  end;
  if not AcquireGate(Problem) then
  begin
    Result := Problem;
    Exit;
  end;
  Kind := StateKind(Phase, Added, Created);
  if Kind = 2 then
  begin
    ReleaseGate;
    Result := 'The installation state ' + StatePath + ' is not one this setup wrote, or could not be read, so it is left as it is.';
    Exit;
  end;
  Own := Kind = 1;
  if not PathPresence(App, AppFound) then
  begin
    ReleaseGate;
    Result := 'Windows could not tell whether ' + App + ' exists, so nothing is changed.';
    Exit;
  end;
  if AppFound and not IsPlainDirectory(App) then
  begin
    ReleaseGate;
    Result := App + ' is not a plain folder, so it is left as it is.';
    Exit;
  end;
  // Without a record of this installer's, a folder already there, empty or not, is someone else's.
  if AppFound and not Own then
  begin
    ReleaseGate;
    Result := 'The folder ' + App + ' already exists and is not a urx-cli installation, so it is left as it is.';
    Exit;
  end;
  PathAdded := Own and Added;
  PathCreated := Own and Created;
  // The record says installing before the first change (K19).
  if not WriteState('installing', Problem) then
  begin
    ReleaseGate;
    Result := Problem;
  end;
end;

procedure CurStepChanged(CurStep: TSetupStep);
var
  Problem: String;
begin
  if CurStep <> ssPostInstall then
    Exit;
  if not VerifyOwnedFiles(Problem) then
  begin
    FailInstall(Problem);
    Exit;
  end;
  if not RegisterPath(Problem) then
  begin
    FailInstall(Problem);
    Exit;
  end;
  if not WriteState('complete', Problem) then
    FailInstall(Problem);
end;

function GetCustomSetupExitCode: Integer;
begin
  if InstallFailed then
    Result := 1
  else
    Result := 0;
end;

procedure DeinitializeSetup;
begin
  ReleaseGate;
end;

{ Takes the gate and checks the state record; nothing changes before the
  user confirms the removal. }
function InitializeUninstall: Boolean;
var
  Problem, Phase: String;
  Added, Created: Boolean;
begin
  Result := False;
  Added := False;
  Created := False;
  if not AcquireGate(Problem) then
  begin
    SuppressibleMsgBox(Problem, mbError, MB_OK, IDOK);
    Exit;
  end;
  case StateKind(Phase, Added, Created) of
    0:
      begin
        // Without the record there is no telling whether the PATH entry is this installer's, so nothing is removed.
        ReleaseGate;
        Problem := 'The installation state ' + StatePath + ' is missing, so this removal cannot tell which PATH entry urx-cli added and changes nothing.';
        Log('urx-cli: ' + Problem);
        SuppressibleMsgBox(Problem + #13#10 + 'To remove urx-cli by hand, first move any files of your own out of ' + ExpandConstant('{app}') + ', then delete that folder. Take ' + ExpandConstant('{app}\bin') + ' off your PATH only if it was not there before urx-cli was installed.', mbError, MB_OK, IDOK);
        Exit;
      end;
    1:
      begin
        PathAdded := Added;
        PathCreated := Created;
      end;
    2:
      begin
        ReleaseGate;
        SuppressibleMsgBox('The installation state ' + StatePath + ' is not one this setup wrote, or could not be read, so it is left as it is.', mbError, MB_OK, IDOK);
        Exit;
      end;
  end;
  Result := True;
end;

procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
var
  Problem, Remaining: String;
begin
  if CurUninstallStep = usUninstall then
  begin
    // Nothing has changed yet: a file or folder the removal could not delete stops it here.
    Remaining := UndeletableOwned;
    if Remaining <> '' then
    begin
      Problem := 'These files and folders of urx-cli cannot be removed now: ' + Remaining + '.';
      Log('urx-cli: ' + Problem);
      SuppressibleMsgBox('urx-cli is not removed: ' + Problem + #13#10 + 'Nothing was changed. Close what has them open, then run this removal again.', mbError, MB_OK, IDOK);
      Abort;
    end;
    // The removal starts now: the record says removing before the first file goes, so a stopped removal leaves urx unavailable.
    if not WriteState('removing', Problem) then
    begin
      Log('urx-cli: ' + Problem);
      SuppressibleMsgBox(Problem, mbError, MB_OK, IDOK);
      Abort;
    end;
    Exit;
  end;
  if CurUninstallStep <> usPostUninstall then
    Exit;
  Problem := '';
  Remaining := RemainingOwnedFiles;
  if Remaining <> '' then
    Problem := 'These files of urx-cli could not be removed: ' + Remaining + '.';
  // UnregisterPath leaves Problem empty when it takes the entry off, and names what failed otherwise.
  if (Problem = '') and PathAdded then
    if not UnregisterPath(Problem) then
      Log('urx-cli: ' + Problem);
  if Problem <> '' then
  begin
    // Inno Setup has already deleted this uninstaller and its Apps & features entry, so only setup
    // can go on: the record stays removing, setup installs again over what is left, and its
    // uninstaller then removes urx-cli.
    Log('urx-cli: ' + Problem);
    SuppressibleMsgBox('urx-cli is not removed completely: ' + Problem + #13#10 + 'Run setup to install urx-cli again, then remove it.', mbError, MB_OK, IDOK);
    Exit;
  end;
  RemoveEmptyOwnedFolders;
  // The gate and its folder stay (K21); the completed removal leaves no state.
  if not DeleteFile(StatePath) then
    Log('urx-cli: the installation state ' + StatePath + ' could not be deleted.');
end;

procedure DeinitializeUninstall;
begin
  ReleaseGate;
end;
