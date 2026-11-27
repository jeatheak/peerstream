//go:build !windows

package peer

import (
	"os/exec"
	"runtime"
)

func OpenBrowser(url string) {
	name := "xdg-open"
	if runtime.GOOS == "darwin" {
		name = "open"
	}
	cmd := exec.Command(name, url)
	if err := cmd.Start(); err == nil {
		go cmd.Wait()
	} else {
		LogError(err)
	}
}
