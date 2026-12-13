param(
    [string]$IdentityName,
    [string]$Publisher,
    [string]$PublisherDisplayName,
    [string]$OutputDirectory = 'src-tauri/target/msix',
    [switch]$LocalTest
)

$ErrorActionPreference = 'Stop'
if ($LocalTest) {
    $IdentityName = 'DiskBreeze.LocalTest'
    $Publisher = 'CN=DiskBreeze Local Test, OID.2.25.311729368913984317654407730594956997722=1'
    $PublisherDisplayName = 'DiskBreeze Local Test'
} elseif (-not $IdentityName -or -not $Publisher -or -not $PublisherDisplayName) {
    throw 'Supply the package name, publisher, and publisher display name from Partner Center.'
}
$repo = Split-Path $PSScriptRoot -Parent
$version = (Get-Content (Join-Path $repo 'src-tauri/tauri.conf.json') -Raw | ConvertFrom-Json).version
if ($version -notmatch '^\d+\.\d+\.\d+$') { throw 'The app version must have three numeric parts.' }

$sdk = Join-Path ${env:ProgramFiles(x86)} 'Windows Kits/10/bin'
$makeAppx = Get-ChildItem $sdk -Directory |
    Where-Object { $_.Name -match '^\d+(\.\d+){3}$' } |
    Sort-Object { [version]$_.Name } -Descending |
    ForEach-Object { Join-Path $_.FullName 'x64/makeappx.exe' } |
    Where-Object { Test-Path -LiteralPath $_ } |
    Select-Object -First 1
if (-not $makeAppx) { throw 'Install the Windows SDK with MakeAppx.exe.' }
$makePri = Join-Path (Split-Path $makeAppx -Parent) 'makepri.exe'
if (-not (Test-Path -LiteralPath $makePri)) { throw 'Install the Windows SDK with MakePri.exe.' }

$previousStoreFlag = $env:VITE_DISKBREEZE_STORE
$previousTestFlag = $env:VITE_DISKBREEZE_STORE_TEST
$env:VITE_DISKBREEZE_STORE = '1'
$env:VITE_DISKBREEZE_STORE_TEST = if ($LocalTest) { '1' } else { $null }
Push-Location $repo
try {
    npm run tauri -- build --no-bundle --target x86_64-pc-windows-msvc
    if ($LASTEXITCODE -ne 0) { throw 'DiskBreeze Store build failed.' }
    $output = (New-Item -ItemType Directory -Path $OutputDirectory -Force).FullName
} finally {
    Pop-Location
    $env:VITE_DISKBREEZE_STORE = $previousStoreFlag
    $env:VITE_DISKBREEZE_STORE_TEST = $previousTestFlag
}

$stage = New-Item -ItemType Directory -Path (Join-Path $output ('stage-' + [guid]::NewGuid()))
$priConfig = Join-Path $output ($stage.Name + '-priconfig.xml')
try {
    Copy-Item -LiteralPath (Join-Path $repo 'src-tauri/target/x86_64-pc-windows-msvc/release/diskbreeze.exe') -Destination $stage.FullName
    $assets = New-Item -ItemType Directory -Path (Join-Path $stage.FullName 'Assets')
    foreach ($name in @('StoreLogo.png', 'Square44x44Logo.png', 'Square150x150Logo.png')) {
        Copy-Item -LiteralPath (Join-Path $repo "src-tauri/icons/$name") -Destination $assets.FullName
    }

    # Windows uses unplated target-size assets to show the icon without a square backing.
    # Generate into a scratch folder so tauri icon doesn't overwrite StoreLogo/Square* or leave .icns/.ico in Assets.
    $targetSizes = @(16, 20, 24, 30, 32, 36, 40, 44, 48, 60, 64, 72, 80, 96, 256)
    $pngArgs = foreach ($size in $targetSizes) { '--png'; "$size" }
    $iconTmp = New-Item -ItemType Directory -Path (Join-Path $stage.FullName '_icons_tmp')
    try {
        & (Join-Path $repo 'node_modules/.bin/tauri.cmd') icon (Join-Path $repo 'public/logo.svg') --output $iconTmp.FullName @pngArgs
        if ($LASTEXITCODE -ne 0) { throw 'Could not generate Windows taskbar icons.' }
        foreach ($size in $targetSizes) {
            $source = Join-Path $iconTmp.FullName "${size}x${size}.png"
            $stem = "Square44x44Logo.targetsize-$size"
            $unplated = Join-Path $assets.FullName "${stem}_altform-unplated.png"
            Move-Item -LiteralPath $source -Destination $unplated
            Copy-Item -LiteralPath $unplated -Destination (Join-Path $assets.FullName "${stem}_altform-lightunplated.png")
        }
    } finally {
        if (Test-Path -LiteralPath $iconTmp.FullName) { Remove-Item -LiteralPath $iconTmp.FullName -Recurse -Force }
    }

    [xml]$manifest = Get-Content (Join-Path $PSScriptRoot 'AppxManifest.xml') -Raw
    if ($LocalTest) {
        $manifest.Package.Properties.DisplayName = 'DiskBreeze Local Test'
        $manifest.Package.Applications.Application.VisualElements.SetAttribute('DisplayName', 'DiskBreeze Local Test')
    }
    $manifest.Package.Identity.SetAttribute('Name', $IdentityName)
    $manifest.Package.Identity.SetAttribute('Publisher', $Publisher)
    $manifest.Package.Identity.SetAttribute('Version', "$version.0")
    $manifest.Package.Properties.PublisherDisplayName = $PublisherDisplayName
    $manifest.Save((Join-Path $stage.FullName 'AppxManifest.xml'))

    & $makePri createconfig /cf $priConfig /dq en-US
    if ($LASTEXITCODE -ne 0) { throw 'Could not create the resource index configuration.' }
    & $makePri new /pr $stage.FullName /cf $priConfig /of (Join-Path $stage.FullName 'resources.pri')
    if ($LASTEXITCODE -ne 0) { throw 'Could not index the Windows icon variants.' }

    $suffix = if ($LocalTest) { '_LocalTest' } else { '' }
    $msix = Join-Path $output "DiskBreeze_${version}_x64${suffix}.msix"
    & $makeAppx pack /d $stage.FullName /p $msix /o
    if ($LASTEXITCODE -ne 0) { throw 'MakeAppx failed.' }
    Write-Output $msix
} finally {
    if (Test-Path -LiteralPath $priConfig) { Remove-Item -LiteralPath $priConfig }
    $resolvedStage = (Resolve-Path -LiteralPath $stage.FullName).Path
    if ((Split-Path $resolvedStage -Parent) -eq $output -and (Split-Path $resolvedStage -Leaf) -like 'stage-*') {
        Remove-Item -LiteralPath $resolvedStage -Recurse -Force
    }
}
