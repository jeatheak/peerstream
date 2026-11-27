#!/usr/bin/env sh
# Only needed when the original logo changes; ordinary builds use the checked-in resources.
set -eu
go run ./tools/icon
go run github.com/akavel/rsrc@v0.10.2 -arch amd64 -ico web/branding/peerstream.ico -o cmd/peerstream/rsrc_windows_amd64.syso
