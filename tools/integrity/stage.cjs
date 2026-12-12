'use strict';
// Standalone on macOS / Linux: .NET 8 and a C++17 compiler. No player or device needed.
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const { execFileSync } = require('node:child_process');
const root = path.resolve(process.argv[2] || path.join(__dirname, '..', '..'));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'miku-stage-'));
try {
  for (const name of ['Native', 'Settings', 'Stage', 'ProDspExtension'])
    fs.copyFileSync(path.join(root, 'De-Asspy/src/ProDsp', name + '.cs'), path.join(dir, name + '.cs'));
  fs.copyFileSync(path.join(root, 'MIKU.Extensibility/Contracts.cs'), path.join(dir, 'Contracts.cs'));
  fs.copyFileSync(path.join(__dirname, 'stage.cs'), path.join(dir, 'Program.cs'));
  fs.writeFileSync(path.join(dir, 'stage.csproj'), '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net8.0</TargetFramework><OutputType>Exe</OutputType><ImplicitUsings>enable</ImplicitUsings><AllowUnsafeBlocks>true</AllowUnsafeBlocks></PropertyGroup></Project>');
  const opts = { cwd: dir, stdio: 'inherit', timeout: 120000 };
  const dotnet = process.env.MIKU_TEST_DOTNET || 'dotnet';
  execFileSync(dotnet, ['build', '-c', 'Release', '--verbosity', 'quiet', '-p:UseSharedCompilation=false'], opts);
  const dest = path.join(dir, 'bin/Release/net8.0');
  const mac = process.platform === 'darwin';
  execFileSync(process.env.CXX || 'c++', ['-std=c++17', '-O2', '-fPIC', '-pthread', mac ? '-dynamiclib' : '-shared',
    '-I', path.join(root, 'De-Asspy/native'), path.join(__dirname, 'stage.cpp'), '-o', path.join(dest, mac ? 'libprodsp.dylib' : 'libprodsp.so')], opts);
  execFileSync(dotnet, [path.join(dest, 'stage.dll')], opts);
} finally { fs.rmSync(dir, { recursive: true, force: true }); }
