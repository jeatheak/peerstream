// Package peerstream embeds repository-level release documents into the application.
package peerstream

import _ "embed"

// Changelog is the release history shown in the app's "What's new" dialog.
//
//go:embed CHANGELOG.md
var Changelog string
