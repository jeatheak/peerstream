//go:build !windows

package peer

// The standalone release currently provides a native tray on Windows.
func startTray(url string, quit func()) (func(), bool) { return func() {}, false }
