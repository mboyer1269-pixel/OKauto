# Package the already-tested Vite output. No profile data or build cache is copied.
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$app = Join-Path $root 'apps/extension'
$dist = Join-Path $app 'dist'
$manifest = Get-Content -Raw -LiteralPath (Join-Path $dist 'manifest.json') | ConvertFrom-Json
$version = (Get-Content -Raw -LiteralPath (Join-Path $app 'package.json') | ConvertFrom-Json).version
if ($version -notmatch '^\d+\.\d+\.\d+$' -or $manifest.version -ne $version -or $manifest.manifest_version -ne 3) {
  throw 'Rebuild the extension before packaging.'
}
$name = "Suivia-Auto-Extension-Chrome-v$version"
$zip = Join-Path $root "$name.zip"
$folder = Join-Path $root $name
$latest = Join-Path $root 'Suivia-Auto-Extension-Chrome.zip'
if ((Test-Path -LiteralPath $zip) -or (Test-Path -LiteralPath $folder)) {
  throw 'A release with this version already exists. Keep previous releases intact.'
}
if (Test-Path -LiteralPath $latest) {
  $hash = (Get-FileHash -LiteralPath $latest).Hash
  $backups = Get-ChildItem -LiteralPath $root -File -Filter 'Suivia-Auto-Extension-Chrome-v*.zip'
  if (-not ($backups | Where-Object { (Get-FileHash -LiteralPath $_.FullName).Hash -eq $hash })) {
    throw 'The current generic ZIP has no versioned backup.'
  }
}
$files = @{}
foreach ($item in (Get-ChildItem -LiteralPath $dist -File -Recurse -Force)) {
  $relative = [IO.Path]::GetRelativePath($dist, $item.FullName).Replace('\', '/')
  if ($relative -cnotmatch '^(manifest\.json|background\.js|content\.js|app-bridge\.js|popup/index\.html|icons/icon(16|48|128)\.png|assets/[a-zA-Z0-9_-]+\.(js|css))$') {
    throw "Unexpected output: $relative"
  }
  $files[$relative] = $item.FullName
}
foreach ($required in @('manifest.json', $manifest.background.service_worker, $manifest.action.default_popup) +
    @($manifest.content_scripts.js) + @($manifest.icons.PSObject.Properties.Value)) {
  if (-not $files.ContainsKey($required)) { throw "Missing manifest resource: $required" }
}
$files['INSTALLATION.txt'] = Join-Path $app 'INSTALLATION.txt'
$archive = [IO.Compression.ZipFile]::Open($zip, [IO.Compression.ZipArchiveMode]::Create)
try {
  foreach ($relative in ($files.Keys | Sort-Object)) {
    [void][IO.Compression.ZipFileExtensions]::CreateEntryFromFile($archive, $files[$relative], $relative)
  }
} finally { $archive.Dispose() }
[IO.Compression.ZipFile]::ExtractToDirectory($zip, $folder)
foreach ($relative in $files.Keys) {
  $sourceHash = (Get-FileHash -LiteralPath $files[$relative]).Hash
  if ((Get-FileHash -LiteralPath (Join-Path $folder $relative)).Hash -ne $sourceHash) {
    throw "Checksum mismatch: $relative"
  }
}
Copy-Item -LiteralPath $zip -Destination $latest -Force
Get-FileHash -LiteralPath $zip, $latest | Select-Object Path, Hash | Format-List
Write-Output "Verified $($files.Count) files after extraction."
