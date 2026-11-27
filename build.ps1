param(
    [switch]$WindowsOnly
)

$ErrorActionPreference = 'Stop'
Set-Location $PSScriptRoot
New-Item -ItemType Directory -Force dist | Out-Null

$version = (Get-Content internal/buildinfo/VERSION -Raw).Trim()
$revision = 'unknown'
if ((Test-Path .git) -and (Get-Command git -ErrorAction SilentlyContinue)) {
    $hash = git rev-parse --short HEAD 2>$null
    if ($LASTEXITCODE -eq 0) {
        $revision = $hash
        if (git status --porcelain) { $revision += '-dirty' }
    }
}

$flags = "-s -w -X peerstream/internal/buildinfo.Version=$version -X peerstream/internal/buildinfo.Revision=$revision"
$prevEnv = @{
    CGO_ENABLED = $env:CGO_ENABLED
    GOOS        = $env:GOOS
    GOARCH      = $env:GOARCH
    GOARM       = $env:GOARM
}

try {
    $env:CGO_ENABLED = '0'
    $env:GOOS = 'windows'
    $env:GOARCH = 'amd64'
    Remove-Item Env:GOARM -ErrorAction SilentlyContinue
    go build -trimpath -ldflags="$flags -H=windowsgui" -o dist/PeerStream.exe ./cmd/peerstream
    if ($LASTEXITCODE -ne 0) { throw 'Windows Go build failed' }

    if (-not $WindowsOnly) {
        $env:GOOS = 'linux'
        $env:GOARCH = 'amd64'
        go build -trimpath -ldflags="$flags" -o dist/peerstream ./cmd/peerstream
        if ($LASTEXITCODE -ne 0) { throw 'Linux/Ubuntu Go build failed' }

        $env:GOARCH = 'arm'
        $env:GOARM = '7'
        go build -trimpath -ldflags="$flags" -o dist/peerstream-server-armv7 ./cmd/peerstream-server
        if ($LASTEXITCODE -ne 0) { throw 'Raspberry Pi ARMv7 Go build failed' }
    }
} finally {
    foreach ($entry in $prevEnv.GetEnumerator()) {
        if ($null -eq $entry.Value) {
            Remove-Item "Env:$($entry.Key)" -ErrorAction SilentlyContinue
        } else {
            Set-Item "Env:$($entry.Key)" $entry.Value
        }
    }
}
