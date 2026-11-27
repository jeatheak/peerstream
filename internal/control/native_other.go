//go:build !windows || !amd64

package control

import "errors"

func Available() bool { return false }
func Native() (Driver, error) {
	return nil, errors.New("Native remote control requires Windows amd64 with one monitor")
}
