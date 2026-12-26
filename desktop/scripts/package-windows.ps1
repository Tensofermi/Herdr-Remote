#Requires -Version 7.3
param(
    [Parameter(Mandatory)] [string] $OutputDir,
    [string] $ReleaseDir = "$PSScriptRoot/../../target/release",
    [ValidateSet('msvc', 'gnu')] [string] $Toolchain = 'msvc',
    [ValidatePattern('^[0-9a-fA-F]{40}$')] [string] $ExpectedSignerThumbprint
)
$ErrorActionPreference = 'Stop'
if (Test-Path -LiteralPath $OutputDir) { throw "Choose a new output directory: $OutputDir" }
$desktop = "$PSScriptRoot/.."
$version = (Get-Content -Raw -LiteralPath "$desktop/package.json" | ConvertFrom-Json).version
$config = Get-Content -Raw -LiteralPath "$desktop/src-tauri/tauri.conf.json" | ConvertFrom-Json
$cargo = Get-Content -Raw -LiteralPath "$desktop/src-tauri/Cargo.toml"
if ($version -notmatch '^\d+\.\d+\.\d+$' -or $config.version -ne $version -or
    $cargo -notmatch '(?m)^version\s*=\s*"([^"]+)"' -or $Matches[1] -ne $version) {
    throw 'Desktop package, Tauri and Cargo versions must match'
}

$exe = 'herdr-romote.exe'
$installer = "bundle/nsis/Herdr Remote_$($version)_x64-setup.exe"
$zip = "Herdr-Remote-$version-Windows-x64-portable.zip"
foreach ($file in $exe, $installer) {
    $info = (Get-Item -LiteralPath "$ReleaseDir/$file").VersionInfo
    if ($info.ProductName -ne $config.productName -or $info.ProductVersion -ne $version -or $info.FileVersion -ne $version) {
        throw "$file has the wrong product or version, expected $($config.productName) $version"
    }
    if ($PSBoundParameters.ContainsKey('ExpectedSignerThumbprint')) {
        $signature = Get-AuthenticodeSignature -LiteralPath "$ReleaseDir/$file"
        if ($signature.Status -ne 'Valid' -or $signature.SignerCertificate.Thumbprint -ne $ExpectedSignerThumbprint) {
            throw "$file does not have the expected valid publisher signature"
        }
    }
}

# The NSIS bootstrapper itself can be 32-bit. Check the actual app and its native dependencies.
$files = @($exe)
if ($Toolchain -eq 'gnu') { $files += 'WebView2Loader.dll' }
foreach ($file in $files) {
    $path = (Get-Item -LiteralPath "$ReleaseDir/$file").FullName
    $pe = [System.Reflection.PortableExecutable.PEReader]::new([IO.File]::OpenRead($path))
    try {
        if ($pe.PEHeaders.CoffHeader.Machine -ne 'Amd64') { throw "$file must be x64" }
    } finally { $pe.Dispose() }
}

$temp = [IO.Directory]::CreateTempSubdirectory('herdr-win-')
try {
    $portable = $temp.CreateSubdirectory('portable').FullName
    $unpacked = $temp.CreateSubdirectory('unpacked').FullName
    foreach ($file in $files) { Copy-Item -LiteralPath "$ReleaseDir/$file" -Destination $portable }
    $archive = "$($temp.FullName)/$zip"
    [IO.Compression.ZipFile]::CreateFromDirectory($portable, $archive)
    [IO.Compression.ZipFile]::ExtractToDirectory($archive, $unpacked)
    foreach ($file in $files) {
        if ((Get-FileHash -LiteralPath "$unpacked/$file").Hash -ne (Get-FileHash -LiteralPath "$ReleaseDir/$file").Hash) {
            throw "$file differs after extraction"
        }
    }

    $start = [Diagnostics.ProcessStartInfo]::new("$unpacked/$exe", '--offline-smoke')
    $start.UseShellExecute = $false
    $start.WindowStyle = 'Hidden'
    $start.WorkingDirectory = $unpacked
    foreach ($key in 'TEMP', 'TMP', 'TMPDIR') { $start.Environment[$key] = $temp.FullName }
    $start.Environment['PATH'] = "$env:SystemRoot\System32;$env:SystemRoot"
    $start.Environment['WEBVIEW2_USER_DATA_FOLDER'] = "$($temp.FullName)/webview"
    $start.Environment['WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS'] = '--disable-background-networking --disable-component-update --disable-sync --no-first-run --host-resolver-rules="MAP * ~NOTFOUND, EXCLUDE tauri.localhost, EXCLUDE ipc.localhost"'
    $app = [Diagnostics.Process]::Start($start)
    try {
        if (!$app.WaitForExit(75000)) { $app.Kill($true); throw 'Offline startup timed out' }
        if ($app.ExitCode -ne 40) { throw "Offline startup failed, exit $($app.ExitCode)" }
    } finally { $app.Dispose() }

    # Keep the original CI artifact layout for existing release consumers.
    $out = New-Item -ItemType Directory -Path $OutputDir
    $out.CreateSubdirectory('bundle/nsis') | Out-Null
    foreach ($file in $files) { Copy-Item -LiteralPath "$unpacked/$file" -Destination $out.FullName }
    Copy-Item -LiteralPath $archive -Destination $out.FullName
    Copy-Item -LiteralPath "$ReleaseDir/$installer" -Destination "$OutputDir/$installer"
    $checksums = foreach ($file in $files + $zip + $installer) {
        "$((Get-FileHash -LiteralPath "$OutputDir/$file").Hash.ToLowerInvariant())  $file"
    }
    # Some Unix checkers interpret the CR of CRLF as part of the filename.
    [IO.File]::WriteAllText("$OutputDir/SHA256SUMS", ($checksums -join "`n") + "`n", [Text.Encoding]::ASCII)
    Write-Output "Windows x64 $version offline IPC passed (40)" $checksums
} finally {
    if ($temp.Parent.FullName -eq [IO.Path]::TrimEndingDirectorySeparator([IO.Path]::GetTempPath()) -and $temp.Name.StartsWith('herdr-win-')) {
        # WebView2 can keep its profile open briefly after the app exits.
        for ($attempt = 0; $attempt -lt 12; $attempt++) {
            try { Remove-Item -LiteralPath $temp.FullName -Recurse -Force; break }
            catch { Start-Sleep -Milliseconds 250 }
        }
        if (Test-Path -LiteralPath $temp.FullName) { Write-Warning 'The WebView2 temporary directory is still in use' }
    }
}
