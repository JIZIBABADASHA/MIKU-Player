'use strict';
// Run the real platform-independent Windows logic on either OS. The device and
// WinForms edges are fakes; file integrity and player state assertions are real.
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const { spawnSync } = require('node:child_process');
const root = path.resolve(process.argv[2] || path.join(__dirname, '..', '..'));
const dotnet = process.env.MIKU_TEST_DOTNET || 'dotnet';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'miku-integrity-csharp-'));
const escape = s => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
function extract(source, marker) {
  const start = source.indexOf(marker);
  if (start < 0) throw new Error('Probe must follow moved method: ' + marker);
  return source.slice(start, source.indexOf('\n    }', start) + 6);
}
try {
  const host = fs.readFileSync(path.join(root, 'windows/Host/MainForm.cs'), 'utf8');
  const methods = extract(host, '    static Dictionary<string, string> RenameFiles(').replace('    static ', '    public static ')
    + '\n' + extract(host, '    void MoveTrackIds(').replace('    void ', '    public void ');
  fs.writeFileSync(path.join(dir, 'HostProbe.cs'), 'using Miku; using Miku.Library;\npublic class HostProbe { public Settings _s; public Player _player; static void WhenFree(Action a)=>a(); void SaveSoon(){} void Post(string e,object o){}\n' + methods + '\n}');
  const library = fs.readFileSync(path.join(root, 'windows/Library/Library.cs'), 'utf8');
  const gateMethods = ['    public void StartScan(', '    internal sealed class Edit :', '    internal async Task<Edit> BeginEdit(']
    .map(marker => extract(library, marker)).join('\n');
  fs.writeFileSync(path.join(dir, 'GateProbe.cs'), `namespace Gates;
public class MusicLibrary {
  readonly SemaphoreSlim _refreshGate = new(1, 1);
  CancellationTokenSource _scanCts;
  public TaskCompletionSource Scanned = new(TaskCreationOptions.RunContinuationsAsynchronously);
  void Watch() {}
  void Scan(bool full, CancellationToken ct) => Scanned.TrySetResult();
  public bool CanRefresh() { if (!_refreshGate.Wait(0)) return false; _refreshGate.Release(); return true; }
  (string, int) RereadAlbumNow(string id, IReadOnlyDictionary<string,string> moved) => (id,1);
  ${gateMethods}
}`);
  const converter = fs.readFileSync(path.join(root, 'windows/Library/Converter.cs'), 'utf8');
  fs.writeFileSync(path.join(dir, 'RecycleProbe.cs'), `public static class RecycleProbe {
  public static int Calls;
  public static SHFILEOPSTRUCT Last;
  static int SHFileOperation(ref SHFILEOPSTRUCT op) {
    Calls++;
    Last = op;
    op.fAnyOperationsAborted = true;
    return 0;
  }
  ${extract(converter, '    public static void Recycle(')}
  ${extract(converter, '    struct SHFILEOPSTRUCT').replace('    struct', '    public struct')}
}`);
  const cd = fs.readFileSync(path.join(root, 'windows/Library/Cd.cs'), 'utf8');
  fs.writeFileSync(path.join(dir, 'CdCacheProbe.cs'), 'public class CdCacheProbe {\n' + extract(cd, '    static bool IsComplete(').replace('    static ', '    public static ') + '\n}');
  const sources = ['windows/Player.cs', 'windows/Models.cs', 'windows/Audio/IAudioEngine.cs', 'windows/Library/FileMoves.cs', 'windows/Library/Cue.cs',
    'tools/integrity/csharp-program.cs', 'tools/integrity/csharp-stubs.cs'];
  const links = sources.map(f => '<Compile Include="' + escape(path.join(root, f)) + '" />').join('');
  fs.writeFileSync(path.join(dir, 'probe.csproj'), '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net8.0</TargetFramework><OutputType>Exe</OutputType><ImplicitUsings>enable</ImplicitUsings><Nullable>disable</Nullable></PropertyGroup><ItemGroup>' + links + '</ItemGroup></Project>');
  const r = spawnSync(dotnet, ['run', '--project', path.join(dir, 'probe.csproj'), '-c', 'Release', '--verbosity', 'quiet'],
    { stdio: 'inherit', timeout: 120000, env: { ...process.env, DOTNET_CLI_TELEMETRY_OPTOUT: '1' } });
  if (r.error) throw r.error;
  process.exitCode = r.status === 0 ? 0 : 1;
} finally { fs.rmSync(dir, { recursive: true, force: true }); }
