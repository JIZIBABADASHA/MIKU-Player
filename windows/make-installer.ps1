#Requires -Version 5.1
# Builds MIKU-Setup-<ver>.exe: self-contained MIKU + LGPL ffmpeg, packed with Inno Setup.
# Started by make-installer.cmd.
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$Src   = $PSScriptRoot
$Tools = Join-Path (Split-Path $Src -Parent) '.tools'
$Dist  = Join-Path $Src 'dist\MIKU'
$Log   = Join-Path $Src 'installer.log'
$Out   = Join-Path (Split-Path $Src -Parent) 'MIKU-Setup'
Set-Content -Path (Join-Path $Src 'installer-result.txt') -Value 'INSTALLER FAILED' -Encoding ASCII
Set-Content -Path $Log -Value "MIKU installer build $(Get-Date)" -Encoding UTF8
function Say($m) { Write-Host $m; Add-Content -Path $Log -Value $m -Encoding UTF8 }
# run a native tool, appending its output to the log (stderr must not abort the script)
function Run($exe, [string[]]$argv) {
    $old = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
    & $exe @argv 2>&1 | ForEach-Object { "$_" } | Add-Content -Path $Log -Encoding UTF8
    $code = $LASTEXITCODE
    $ErrorActionPreference = $old
    return $code
}
function Fail($m) { Say ''; Say "失敗：$m"; Say "詳細內容在 $Log"; exit 1 }
# extension modules: sources under ..\Extensions\<Name>\src\<Project>\<Project>.Extension.csproj (same pattern as MIKU.csproj)
function Find-Extensions {
    $root = Join-Path (Split-Path $Src -Parent) 'Extensions'
    if (-not (Test-Path $root)) { return @() }
    return @(Get-ChildItem $root -Directory | ForEach-Object { Get-ChildItem (Join-Path $_.FullName 'src') -Directory -ErrorAction SilentlyContinue } |
        ForEach-Object { Get-ChildItem $_.FullName -Filter '*.Extension.csproj' -File -ErrorAction SilentlyContinue })
}
# what actually landed in dist\MIKU\ext\<id>\ (name, version of the *.Extension.dll, size)
function Show-PackedExtensions {
    $ext = Join-Path $Dist 'ext'
    $dirs = @(if (Test-Path $ext) { Get-ChildItem $ext -Directory | Sort-Object Name })
    if ($dirs.Count -eq 0) { Say '    （這次的安裝檔不含任何 extension）'; return $dirs }
    foreach ($d in $dirs) {
        $dll = Get-ChildItem $d.FullName -Filter '*.Extension.dll' -File | Select-Object -First 1
        $ver = if ($dll) { $v = $dll.VersionInfo; if ($v.ProductVersion) { ($v.ProductVersion -split '\+')[0] } else { $v.FileVersion } } else { '' }
        $size = (Get-ChildItem $d.FullName -Recurse -File | Measure-Object Length -Sum).Sum
        $name = if ($dll) { $dll.BaseName -replace '\.Extension$', '' } else { $d.Name }
        $line = "    ● $name（ext\$($d.Name)）"
        if ($ver) { $line += "  v$ver" }
        $line += "  $([math]::Round($size / 1MB, 1)) MB"
        Say $line
    }
    return $dirs
}
function Get($url, $file) { Say "    下載 $url"; Invoke-WebRequest -Uri $url -OutFile $file -UseBasicParsing }

try {
    # ── 1. .NET 8 SDK ─────────────────────────────────────────
    # Prefer this machine's SDK 8, then one installed earlier under repo/.tools; otherwise install it privately there.
    # This only prepares the build machine. The published app is self-contained.
    Say '[1/4] 準備 .NET 8 SDK...'
    function Read-Sdks([string]$exe) {
        $old = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
        try { return (& $exe --list-sdks 2>$null | Out-String).Trim() } catch { return '' }
        finally { $ErrorActionPreference = $old }
    }
    $localDotnet = Join-Path $Tools 'dotnet\dotnet.exe'
    $systemCommand = Get-Command dotnet.exe -ErrorAction SilentlyContinue
    $candidates = @()
    if ($systemCommand) { $candidates += $systemCommand.Source }
    $candidates += $localDotnet
    $dotnet = $null
    $sdks = ''
    foreach ($candidate in $candidates) {
        if (Test-Path $candidate) {
            $candidateSdks = Read-Sdks $candidate
            if ($candidateSdks -match '(?m)^8\.\d+\.\d+') {
                $dotnet = $candidate
                $sdks = $candidateSdks
                break
            }
        }
    }
    if (-not $dotnet) {
        $dotnetDir = Split-Path $localDotnet -Parent
        New-Item -ItemType Directory -Force -Path $dotnetDir | Out-Null
        $installScript = Join-Path $env:TEMP ('miku-dotnet-install-' + [guid]::NewGuid().ToString('N') + '.ps1')
        try {
            Get 'https://dot.net/v1/dotnet-install.ps1' $installScript
            $code = Run 'powershell.exe' @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $installScript,
                '-Channel', '8.0', '-InstallDir', $dotnetDir, '-Architecture', 'x64', '-NoPath')
            if ($code -ne 0) { Fail '自動安裝 .NET 8 SDK 失敗，請查看 installer.log' }
        } catch {
            Fail "下載 .NET 8 安裝程式失敗（$($_.Exception.Message)）；請檢查網路連線後重試"
        } finally {
            Remove-Item $installScript -Force -ErrorAction SilentlyContinue
        }
        $dotnet = $localDotnet
        $sdks = Read-Sdks $dotnet
        if ($sdks -notmatch '(?m)^8\.\d+\.\d+') { Fail '找不到 .NET 8 SDK；請查看 installer.log' }
    }
    Say "    使用 .NET 8 SDK：$dotnet"

    # ── 2. self-contained publish ────────────────────────────
    Say '[2/4] 編譯 MIKU（獨立版，使用者不需要安裝 .NET）...'
    # extension modules kept as git submodules (Daphne, MoodWave): a plain clone leaves their folders empty.
    # Only those not checked out yet are fetched; one already there stays at whatever commit it is on.
    # MIKU_NO_EXT=1: MIKU alone, as the Release installer (the modules ship as their own zips; MIKU.csproj skips them too)
    $noExt = $env:MIKU_NO_EXT -eq '1'
    $repo = Split-Path $Src -Parent
    if (-not $noExt -and (Test-Path (Join-Path $repo '.gitmodules')) -and (Get-Command git -ErrorAction SilentlyContinue)) {
        $old = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
        $missing = @(& git -C $repo submodule status 2>$null | Where-Object { $_ -match '^-\S+\s+(\S+)' } | ForEach-Object { $Matches[1] })
        $ErrorActionPreference = $old
        if ($missing.Count -gt 0) {
            Say "    取得 extension 的 git submodule：$($missing -join '、')"
            if ((Run 'git' (@('-C', $repo, 'submodule', 'update', '--init', '--recursive', '--') + $missing)) -ne 0) {
                Say '    ⚠ 取得 git submodule 失敗（請查看 installer.log），已經取得的照常打包'
            }
        }
    }
    $found = @(if (-not $noExt) { Find-Extensions })
    if ($noExt) { Say '    MIKU_NO_EXT=1：不打包 extension，只打包 MIKU 本體' }
    elseif ($found.Count -gt 0) {
        Say "    找到 $($found.Count) 個 extension，會一起打包："
        foreach ($p in $found) { Say "      - $($p.BaseName -replace '\.Extension$', '')（Extensions\$((Split-Path (Split-Path (Split-Path $p.DirectoryName -Parent) -Parent) -Leaf))）" }
        if ($found | Where-Object { $_.BaseName -eq 'Daphne.Extension' }) {
            Say '    （Daphne 的 C++ 引擎：這台電腦沒有 Visual Studio C++ 工具時，第一次會下載 MSVC、CMake 到 .tools，約需數分鐘）'
        }
    } else { Say '    沒有找到 extension（..\Extensions 下沒有 *.Extension.csproj），只打包 MIKU 本體' }
    $env:DOTNET_CLI_TELEMETRY_OPTOUT = '1'; $env:DOTNET_NOLOGO = '1'
    if (Test-Path (Join-Path $Src 'dist')) { Remove-Item (Join-Path $Src 'dist') -Recurse -Force }
    $code = Run $dotnet @('publish', (Join-Path $Src 'MIKU.csproj'), '-c', 'Release', '-r', 'win-x64', '--self-contained', 'true',
        '-o', $Dist, '-p:DebugType=none', '-p:PublishReferencesDocumentationFiles=false')
    if ($code -ne 0) { Fail '編譯失敗' }
    foreach ($p in 'debug', 'wwwroot\mock.js', 'Microsoft.Web.WebView2.Wpf.dll') {
        $f = Join-Path $Dist $p; if (Test-Path $f) { Remove-Item $f -Recurse -Force }
    }
    Get-ChildItem $Dist -Filter *.xml | Remove-Item -Force
    Get-ChildItem $Dist -Filter *.pdb | Remove-Item -Force
    Say '    已放進安裝檔的 extension：'
    $packed = @(Show-PackedExtensions)
    if ($found.Count -ne $packed.Count) { Say "    ⚠ 找到 $($found.Count) 個 extension，但只打包了 $($packed.Count) 個；請查看 installer.log" }

    # ── 3. ffmpeg (LGPL build) ─────────────────────────────
    Say '[3/4] 準備 ffmpeg（LGPL 版）...'
    # The shared build: ffmpeg.exe and ffprobe.exe are small and share one set of av*.dll next to them. The static
    # build carried the whole of FFmpeg twice, once in each exe (about 260 MB of the 665 MB install).
    $ff = Join-Path $Tools 'ffmpeg-shared'
    New-Item -ItemType Directory -Force -Path $ff | Out-Null
    if (-not (Test-Path (Join-Path $ff 'ffmpeg.exe'))) {
        try {
            $zip = Join-Path $env:TEMP 'miku-ffmpeg.zip'; $tmp = Join-Path $env:TEMP 'miku-ffmpeg'
            Get 'https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-win64-lgpl-shared.zip' $zip
            if (Test-Path $tmp) { Remove-Item $tmp -Recurse -Force }
            Expand-Archive $zip $tmp -Force
            $bin = Get-ChildItem $tmp -Recurse -Filter 'ffmpeg.exe' | Select-Object -First 1
            if (-not $bin) { throw 'no ffmpeg.exe in the archive' }
            Get-ChildItem $bin.DirectoryName -File | Where-Object { $_.Name -ne 'ffplay.exe' } | Copy-Item -Destination $ff
            Get-ChildItem $tmp -Recurse -Filter 'LICENSE.txt' | Select-Object -First 1 | Copy-Item -Destination $ff
            Remove-Item $zip, $tmp -Recurse -Force
        } catch {
            Say "    下載失敗（$($_.Exception.Message)），改用這台電腦上已安裝的 ffmpeg"
            foreach ($n in 'ffmpeg', 'ffprobe') {
                $c = Get-Command $n -ErrorAction SilentlyContinue
                if ($c) { Copy-Item $c.Source -Destination $ff }
            }
        }
    }
    if (-not (Test-Path (Join-Path $ff 'ffmpeg.exe'))) { Fail '找不到 ffmpeg（下載失敗，這台電腦也沒有安裝）' }
    $dff = Join-Path $Dist 'ffmpeg'
    New-Item -ItemType Directory -Force -Path $dff | Out-Null
    Get-ChildItem $ff -File | Copy-Item -Destination $dff
    # the files this version installs (not the modules in ext\, which the updater keeps): the next installer removes
    # those of them it no longer has (installer.iss DropOldFiles), so an update leaves nothing of the old version behind
    $manifest = Join-Path $Dist 'install-files.txt'
    $root = (Resolve-Path $Dist).Path.TrimEnd('\')
    $rel = Get-ChildItem $Dist -Recurse -File | ForEach-Object { $_.FullName.Substring($root.Length).TrimStart('\') } |
        Where-Object { $_ -notmatch '^ext\\' -and $_ -ne 'install-files.txt' } | Sort-Object
    [IO.File]::WriteAllLines($manifest, [string[]]$rel, (New-Object Text.UTF8Encoding $false))

    # ── 4. Inno Setup ───────────────────────────────────────
    Say '[4/4] 準備 Inno Setup...'
    $iscc = @(
        (Join-Path $Tools 'inno\ISCC.exe'),
        (Join-Path $env:LOCALAPPDATA 'Programs\Inno Setup 6\ISCC.exe'),
        (Join-Path ${env:ProgramFiles(x86)} 'Inno Setup 6\ISCC.exe'),
        (Join-Path $env:ProgramFiles 'Inno Setup 6\ISCC.exe')
    ) | Where-Object { Test-Path $_ } | Select-Object -First 1
    if (-not $iscc) {
        $dir = Join-Path $Tools 'inno'
        $is = Join-Path $env:TEMP 'miku-innosetup.exe'
        function IsExe($f) {
            if (-not (Test-Path $f) -or (Get-Item $f).Length -lt 1MB) { return $false }
            $h = [IO.File]::ReadAllBytes($f)[0..1]; return ($h[0] -eq 0x4D -and $h[1] -eq 0x5A)   # "MZ"
        }
        try {
            # official release on GitHub (the website's download.php can hand back a web page instead of the exe)
            $rel = Invoke-RestMethod 'https://api.github.com/repos/jrsoftware/issrc/releases/latest' -UseBasicParsing
            $asset = $rel.assets | Where-Object { $_.name -match '^innosetup-[\d.]+\.exe$' } | Select-Object -First 1
            if (-not $asset) { throw 'GitHub release has no installer asset' }
            Get $asset.browser_download_url $is
        } catch { Say "    GitHub 下載失敗：$($_.Exception.Message)" }
        if (-not (IsExe $is)) {
            try { Get 'https://jrsoftware.org/download.php/is.exe?site=1' $is } catch { Say "    官網下載失敗：$($_.Exception.Message)" }
        }
        if (IsExe $is) {
            Unblock-File $is
            Start-Sleep -Seconds 2   # let antivirus finish scanning the new file
            $p = Start-Process $is -ArgumentList '/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART', '/CURRENTUSER', '/NOICONS', "/DIR=`"$dir`"" -Wait -PassThru
            Say "    Inno Setup 安裝結束（代碼 $($p.ExitCode)）"
            Remove-Item $is -Force -ErrorAction SilentlyContinue
        }
        $iscc = Join-Path $dir 'ISCC.exe'
        if (-not (Test-Path $iscc) -and (Get-Command winget -ErrorAction SilentlyContinue)) {
            Say '    改用 winget 安裝 Inno Setup...'
            Run 'winget' @('install', '--id', 'JRSoftware.InnoSetup', '-e', '--scope', 'user', '--silent', '--accept-package-agreements', '--accept-source-agreements') | Out-Null
            $iscc = @((Join-Path $env:LOCALAPPDATA 'Programs\Inno Setup 6\ISCC.exe'), (Join-Path ${env:ProgramFiles(x86)} 'Inno Setup 6\ISCC.exe')) |
                Where-Object { Test-Path $_ } | Select-Object -First 1
        }
        if (-not $iscc -or -not (Test-Path $iscc)) { Fail '無法安裝 Inno Setup（可以手動到 https://jrsoftware.org/isdl.php 安裝後再執行一次）' }
    }
    $isl = Join-Path $Src 'ChineseTraditional.isl'
    if (-not (Test-Path $isl)) {
        # Inno Setup 6.5 moved Chinese Traditional from Unofficial to the official languages: try the new place first
        foreach ($u in 'https://raw.githubusercontent.com/jrsoftware/issrc/main/Files/Languages/ChineseTraditional.isl',
                       'https://raw.githubusercontent.com/jrsoftware/issrc/main/Files/Languages/Unofficial/ChineseTraditional.isl') {
            try { Get $u $isl; break } catch { if (Test-Path $isl) { Remove-Item $isl -Force } }
        }
        if (-not (Test-Path $isl)) { Say '    中文語系檔下載失敗，安裝程式改用英文介面' }
    }

    # ── 5. pack ─────────────────────────────────────────────
    Say '[5/5] 產生安裝檔...'
    Push-Location $Src
    $code = Run $iscc @('/Q', (Join-Path $Src 'installer.iss'))
    Pop-Location
    if ($code -ne 0) { Fail '產生安裝檔失敗' }
    $exe = Get-ChildItem $Out -Filter 'MIKU-Setup-*.exe' | Sort-Object LastWriteTime -Descending | Select-Object -First 1
    Set-Content -Path (Join-Path $Src 'installer-result.txt') -Value 'INSTALLER OK' -Encoding ASCII
    Say ''
    Say "完成！安裝檔：$($exe.FullName)（$([math]::Round($exe.Length / 1MB)) MB）"
    Say '包含的 extension：'
    Show-PackedExtensions | Out-Null
    Start-Process explorer.exe "/select,`"$($exe.FullName)`""
}
catch {
    Add-Content -Path $Log -Value ($_ | Out-String) -Encoding UTF8
    Fail $_.Exception.Message
}
