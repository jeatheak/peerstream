// Package buildinfo holds the application release version and build revision.
package buildinfo

import (
	_ "embed"
	"strings"
)

//go:embed VERSION
var releaseVersion string

// Version and Revision can be stamped with Go linker -X flags.
var Version string
var Revision = "development"

func init() {
	if Version == "" {
		Version = strings.TrimSpace(releaseVersion)
	}
}

func String() string { return "PeerStream " + Version + " (" + Revision + ")" }
