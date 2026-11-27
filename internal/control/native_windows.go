//go:build windows && amd64

package control

import (
	"encoding/binary"
	"errors"
	"syscall"
	"unsafe"
)

var user32 = syscall.NewLazyDLL("user32.dll")
var sendInput = user32.NewProc("SendInput")
var metrics = user32.NewProc("GetSystemMetrics")

type nativeDriver struct{}

// Only one monitor is supported: browsers do not expose its desktop origin.
func Available() bool { n, _, _ := metrics.Call(80); return n == 1 }
func Native() (Driver, error) {
	if !Available() {
		return nil, errors.New("Remote control requires a single-monitor Windows desktop")
	}
	return nativeDriver{}, nil
}
func (nativeDriver) Apply(e Event) error {
	if !Available() && (e.Down || e.Kind != "key" && e.Kind != "button" && e.Kind != "button-up") {
		return errors.New("Monitor configuration changed; remote control stopped")
	}
	var data [40]byte // Windows amd64 INPUT: DWORD, alignment padding, 32-byte union.
	put := func(offset int, value uint32) { binary.LittleEndian.PutUint32(data[offset:], value) }
	switch e.Kind {
	case "key":
		put(0, 1)
		binary.LittleEndian.PutUint16(data[8:], keyCode(e.Code))
		flags := uint32(0)
		if !e.Down {
			flags |= 2
		}
		switch e.Code {
		case "ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End", "PageUp", "PageDown", "Insert", "Delete", "ControlRight", "AltRight":
			flags |= 1
		}
		put(12, flags)
	case "move", "button", "button-up":
		put(8, uint32(e.X*65535))
		put(12, uint32(e.Y*65535))
		flags := uint32(0x8001) // ABSOLUTE | MOVE, primary display.
		if e.Kind == "button" || e.Kind == "button-up" {
			down := []uint32{2, 32, 8}
			up := []uint32{4, 64, 16}
			if e.Down {
				flags |= down[e.Button]
			} else {
				flags |= up[e.Button]
				if e.Kind == "button-up" {
					flags = up[e.Button]
				}
			}
		}
		put(20, flags)
	case "wheel":
		put(16, uint32(int32(e.Delta)))
		put(20, 0x800)
	default:
		return errors.New("Invalid native event")
	}
	n, _, _ := sendInput.Call(1, uintptr(unsafe.Pointer(&data[0])), uintptr(len(data)))
	if n != 1 {
		return errors.New("Windows blocked remote input; secure or elevated windows may be unavailable")
	}
	return nil
}
