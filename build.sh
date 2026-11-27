#!/usr/bin/env sh
set -eu
mkdir -p dist
version=$(cat internal/buildinfo/VERSION)
revision=$(git rev-parse --short HEAD 2>/dev/null || printf unknown)
if [ -n "$(git status --porcelain 2>/dev/null)" ]; then revision="$revision-dirty"; fi
flags="-s -w -X peerstream/internal/buildinfo.Version=$version -X peerstream/internal/buildinfo.Revision=$revision"
CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -trimpath -ldflags="$flags" -o dist/peerstream ./cmd/peerstream
CGO_ENABLED=0 GOOS=linux GOARCH=arm GOARM=7 go build -trimpath -ldflags="$flags" -o dist/peerstream-server-armv7 ./cmd/peerstream-server
CGO_ENABLED=0 GOOS=windows GOARCH=amd64 go build -trimpath -ldflags="$flags -H=windowsgui" -o dist/PeerStream.exe ./cmd/peerstream
