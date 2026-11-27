//go:build windows

package peer

import (
	"runtime"
	"syscall"
	"unsafe"
)

// Native notification-area integration keeps the release free of CGO/runtime dependencies.
type trayWindowClass struct {
	Size, Style                        uint32
	Proc                               uintptr
	ClassExtra, WindowExtra            int32
	Instance, Icon, Cursor, Background uintptr
	MenuName, ClassName                *uint16
	SmallIcon                          uintptr
}
type trayPoint struct{ X, Y int32 }
type trayMessage struct {
	Window  uintptr
	Message uint32
	WParam  uintptr
	LParam  uintptr
	Time    uint32
	Point   trayPoint
	Private uint32
}
type trayNotification struct {
	Size                uint32
	Window              uintptr
	ID, Flags, Callback uint32
	Icon                uintptr
	Tip                 [128]uint16
	State, StateMask    uint32
	Info                [256]uint16
	Timeout             uint32
	InfoTitle           [64]uint16
	InfoFlags           uint32
	GUID                [16]byte
	BalloonIcon         uintptr
}

func startTray(url string, quit func()) (func(), bool) {
	user := syscall.NewLazyDLL("user32.dll")
	shell := syscall.NewLazyDLL("shell32.dll")
	kernel := syscall.NewLazyDLL("kernel32.dll")
	ready := make(chan uintptr, 1)
	done := make(chan struct{})
	go func() {
		runtime.LockOSThread()
		defer runtime.UnlockOSThread()
		defer close(done)
		instance, _, _ := kernel.NewProc("GetModuleHandleW").Call(0)
		name, _ := syscall.UTF16PtrFromString("PeerStreamTray")
		icon, _, _ := user.NewProc("LoadIconW").Call(instance, 1)
		if icon == 0 {
			icon, _, _ = user.NewProc("LoadIconW").Call(0, 32512)
		}
		taskbarName, _ := syscall.UTF16PtrFromString("TaskbarCreated")
		taskbarMessage, _, _ := user.NewProc("RegisterWindowMessageW").Call(uintptr(unsafe.Pointer(taskbarName)))
		var notification trayNotification
		addIcon := func() bool {
			ok, _, _ := shell.NewProc("Shell_NotifyIconW").Call(0, uintptr(unsafe.Pointer(&notification)))
			return ok != 0
		}
		callback := syscall.NewCallback(func(window uintptr, message uint32, wparam, lparam uintptr) uintptr {
			switch {
			case taskbarMessage != 0 && message == uint32(taskbarMessage):
				addIcon()
			case message == 0x8001:
				switch uint32(lparam) {
				case 0x0203: // Double-click opens the browser.
					go OpenBrowser(url)
				case 0x0205, 0x007b: // Right-click / context menu.
					menu, _, _ := user.NewProc("CreatePopupMenu").Call()
					if menu == 0 {
						break
					}
					openText, _ := syscall.UTF16PtrFromString("Open PeerStream")
					quitText, _ := syscall.UTF16PtrFromString("Quit PeerStream")
					user.NewProc("AppendMenuW").Call(menu, 0, 1, uintptr(unsafe.Pointer(openText)))
					user.NewProc("AppendMenuW").Call(menu, 0, 2, uintptr(unsafe.Pointer(quitText)))
					var point trayPoint
					user.NewProc("GetCursorPos").Call(uintptr(unsafe.Pointer(&point)))
					user.NewProc("SetForegroundWindow").Call(window)
					command, _, _ := user.NewProc("TrackPopupMenu").Call(menu, 0x0100|0x0002, uintptr(point.X), uintptr(point.Y), 0, window, 0)
					user.NewProc("DestroyMenu").Call(menu)
					user.NewProc("PostMessageW").Call(window, 0, 0, 0)
					if command == 1 {
						go OpenBrowser(url)
					}
					if command == 2 {
						quit()
					}
				}
			case message == 0x0010: // WM_CLOSE
				user.NewProc("DestroyWindow").Call(window)
			case message == 0x0002: // WM_DESTROY
				shell.NewProc("Shell_NotifyIconW").Call(2, uintptr(unsafe.Pointer(&notification)))
				user.NewProc("PostQuitMessage").Call(0)
			default:
				result, _, _ := user.NewProc("DefWindowProcW").Call(window, uintptr(message), wparam, lparam)
				return result
			}
			return 0
		})
		class := trayWindowClass{Size: uint32(unsafe.Sizeof(trayWindowClass{})), Proc: callback, Instance: instance, ClassName: name}
		atom, _, err := user.NewProc("RegisterClassExW").Call(uintptr(unsafe.Pointer(&class)))
		if atom == 0 {
			LogError(err)
			ready <- 0
			return
		}
		defer user.NewProc("UnregisterClassW").Call(uintptr(unsafe.Pointer(name)), instance)
		// Hidden top-level window also receives Explorer's TaskbarCreated broadcast.
		window, _, err := user.NewProc("CreateWindowExW").Call(0, uintptr(unsafe.Pointer(name)), uintptr(unsafe.Pointer(name)), 0, 0, 0, 0, 0, 0, 0, instance, 0)
		if window == 0 {
			LogError(err)
			ready <- 0
			return
		}
		notification = trayNotification{Size: uint32(unsafe.Sizeof(trayNotification{})), Window: window, ID: 1, Flags: 1 | 2 | 4, Callback: 0x8001, Icon: icon}
		copy(notification.Tip[:], syscall.StringToUTF16("PeerStream "+Version))
		if !addIcon() {
			user.NewProc("DestroyWindow").Call(window)
			ready <- 0
			return
		}
		ready <- window
		var message trayMessage
		for {
			result, _, _ := user.NewProc("GetMessageW").Call(uintptr(unsafe.Pointer(&message)), 0, 0, 0)
			if int32(result) <= 0 {
				break
			}
			user.NewProc("TranslateMessage").Call(uintptr(unsafe.Pointer(&message)))
			user.NewProc("DispatchMessageW").Call(uintptr(unsafe.Pointer(&message)))
		}
	}()
	window := <-ready
	if window == 0 {
		return func() {}, false
	}
	return func() {
		user.NewProc("PostMessageW").Call(window, 0x0010, 0, 0)
		<-done
	}, true
}
