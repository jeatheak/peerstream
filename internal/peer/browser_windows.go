//go:build windows

package peer

import (
	"fmt"
	"runtime"
	"syscall"
	"unsafe"
)

type shellExecuteInfo struct {
	Size, Mask                        uint32
	Window                            uintptr
	Verb, File, Parameters, Directory *uint16
	Show                              int32
	Instance, IDList                  uintptr
	Class                             *uint16
	ClassKey                          uintptr
	HotKey                            uint32
	Icon, Process                     uintptr
}

// Ask Windows to open the URL's registered handler directly. No command shell,
// PATH search, rundll32 process, or browser executable discovery is used.
func OpenBrowser(url string) {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	ole := syscall.NewLazyDLL("ole32.dll")
	init, _, _ := ole.NewProc("CoInitializeEx").Call(0, 2|4)
	if int32(init) < 0 {
		LogError(fmt.Errorf("browser COM initialization failed: 0x%x", init))
		return
	}
	defer ole.NewProc("CoUninitialize").Call()
	verb, err := syscall.UTF16PtrFromString("open")
	if err != nil {
		return
	}
	target, err := syscall.UTF16PtrFromString(url)
	if err != nil {
		return
	}
	info := shellExecuteInfo{Size: uint32(unsafe.Sizeof(shellExecuteInfo{})), Mask: 0x100 | 0x400, Verb: verb, File: target, Show: 1}
	ok, _, err := syscall.NewLazyDLL("shell32.dll").NewProc("ShellExecuteExW").Call(uintptr(unsafe.Pointer(&info)))
	if ok == 0 {
		LogError(fmt.Errorf("open default browser: %w", err))
	}
}
