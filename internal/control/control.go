// Package control implements a short-lived, explicitly granted native input lease.
package control

import (
	"errors"
	"math"
	"sync"
	"time"
)

const Lease = 3 * time.Second

type Event struct {
	Kind   string  `json:"kind"`
	X      float64 `json:"x,omitempty"`
	Y      float64 `json:"y,omitempty"`
	Button int     `json:"button,omitempty"`
	Code   string  `json:"code,omitempty"`
	Down   bool    `json:"down,omitempty"`
	Delta  int     `json:"delta,omitempty"`
}

type Driver interface{ Apply(Event) error }
type Grant struct {
	mu         sync.Mutex
	driver     Driver
	token      string
	timer      *time.Timer
	inputTimer *time.Timer
	deadline   time.Time
	held       map[Event]bool
	window     time.Time
	count      int
	lastInput  time.Time
}

func New(driver Driver, token string) *Grant {
	g := &Grant{driver: driver, token: token, held: make(map[Event]bool)}
	g.deadline = time.Now().Add(Lease)
	g.timer = time.AfterFunc(Lease, g.expire)
	return g
}
func (g *Grant) expire() {
	g.mu.Lock()
	defer g.mu.Unlock()
	// A renewal may have won the race with an already firing timer.
	if remaining := time.Until(g.deadline); remaining > 0 && g.token != "" {
		g.timer.Reset(remaining)
		return
	}
	g.revokeLocked()
}
func (g *Grant) Renew(token string) bool {
	g.mu.Lock()
	defer g.mu.Unlock()
	if token == "" || token != g.token || !time.Now().Before(g.deadline) {
		return false
	}
	g.deadline = time.Now().Add(Lease)
	g.timer.Reset(Lease)
	return true
}
func (g *Grant) RevokeToken(token string) bool {
	g.mu.Lock()
	defer g.mu.Unlock()
	if token == "" || token != g.token {
		return false
	}
	g.revokeLocked()
	return true
}
func (g *Grant) Revoke() { g.mu.Lock(); defer g.mu.Unlock(); g.revokeLocked() }
func (g *Grant) revokeLocked() {
	g.token = ""
	if g.timer != nil {
		g.timer.Stop()
	}
	if g.inputTimer != nil {
		g.inputTimer.Stop()
	}
	g.releaseHeldLocked()
}
func (g *Grant) releaseHeldLocked() {
	for e := range g.held {
		e.Down = false
		if e.Kind == "button" {
			e.Kind = "button-up"
		}
		_ = g.driver.Apply(e)
	}
	clear(g.held)
}
func (g *Grant) releaseIdle() {
	g.mu.Lock()
	defer g.mu.Unlock()
	if remaining := 2*time.Second - time.Since(g.lastInput); remaining > 0 && g.token != "" {
		g.inputTimer.Reset(remaining)
		return
	}
	g.releaseHeldLocked()
}
func (g *Grant) Input(token string, e Event) error {
	g.mu.Lock()
	defer g.mu.Unlock()
	if token == "" || token != g.token {
		return errors.New("Remote control permission was not granted")
	}
	if !time.Now().Before(g.deadline) {
		g.revokeLocked()
		return errors.New("Remote control permission expired")
	}
	if !Valid(e) {
		return errors.New("Invalid input event")
	}
	now := time.Now()
	if now.Sub(g.window) >= time.Second {
		g.window = now
		g.count = 0
	}
	g.count++
	if g.count > 150 {
		g.revokeLocked()
		return errors.New("Remote input rate exceeded")
	}
	g.lastInput = now
	if g.inputTimer == nil {
		g.inputTimer = time.AfterFunc(2*time.Second, g.releaseIdle)
	} else {
		g.inputTimer.Reset(2 * time.Second)
	}
	if e.Kind == "keepalive" {
		return nil
	}
	if e.Kind == "release" {
		g.releaseHeldLocked()
		return nil
	}
	if err := g.driver.Apply(e); err != nil {
		g.revokeLocked()
		return err
	}
	if e.Kind == "key" || e.Kind == "button" {
		// Track the input identity only; unrelated payload fields must not
		// create distinct held entries for repeated downs of the same key.
		held := Event{Kind: e.Kind}
		if e.Kind == "key" {
			held.Code = e.Code
		} else {
			held.Button = e.Button
		}
		if e.Down {
			g.held[held] = true
		} else {
			delete(g.held, held)
		}
	}
	return nil
}
func Valid(e Event) bool {
	switch e.Kind {
	case "move", "button":
		return !math.IsNaN(e.X) && !math.IsNaN(e.Y) && !math.IsInf(e.X, 0) && !math.IsInf(e.Y, 0) && e.X >= 0 && e.X <= 1 && e.Y >= 0 && e.Y <= 1 && (e.Kind == "move" || e.Button >= 0 && e.Button <= 2)
	case "key":
		return keyCode(e.Code) != 0
	case "wheel":
		return e.Delta != 0 && e.Delta >= -1200 && e.Delta <= 1200
	case "release", "keepalive":
		return true
	}
	return false
}
func keyCode(code string) uint16 {
	if len(code) == 4 && code[:3] == "Key" && code[3] >= 'A' && code[3] <= 'Z' {
		return uint16(code[3])
	}
	if len(code) == 6 && code[:5] == "Digit" && code[5] >= '0' && code[5] <= '9' {
		return uint16(code[5])
	}
	return namedKeys[code]
}

var namedKeys = map[string]uint16{"Backspace": 8, "Tab": 9, "Enter": 13, "ShiftLeft": 0xa0, "ShiftRight": 0xa1, "ControlLeft": 0xa2, "ControlRight": 0xa3, "AltLeft": 0xa4, "AltRight": 0xa5, "Escape": 27, "Space": 32, "PageUp": 33, "PageDown": 34, "End": 35, "Home": 36, "ArrowLeft": 37, "ArrowUp": 38, "ArrowRight": 39, "ArrowDown": 40, "Insert": 45, "Delete": 46, "Semicolon": 186, "Equal": 187, "Comma": 188, "Minus": 189, "Period": 190, "Slash": 191, "Backquote": 192, "BracketLeft": 219, "Backslash": 220, "BracketRight": 221, "Quote": 222, "F1": 112, "F2": 113, "F3": 114, "F4": 115, "F5": 116, "F6": 117, "F7": 118, "F8": 119, "F9": 120, "F10": 121, "F11": 122, "F12": 123}
