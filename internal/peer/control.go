package peer

import (
	"net/http"
	"peerstream/internal/control"
)

// Native input is a local desktop endpoint only. The appliance never handles it.
func (a *App) remoteControl(w http.ResponseWriter, r *http.Request) {
	var x struct {
		SessionID string        `json:"sessionId"`
		RequestID string        `json:"requestId"`
		Action    string        `json:"action"`
		Token     string        `json:"token"`
		Event     control.Event `json:"event"`
	}
	if !decode(w, r, &x) {
		return
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	s := a.session
	if s == nil || !s.connected || x.SessionID != s.id || x.RequestID == "" || x.RequestID != s.requestID {
		fail(w, 409, "The owning call is no longer active.")
		return
	}
	if s.groupMode {
		fail(w, 409, "Screen control is available only in one-to-one calls.")
		return
	}
	switch x.Action {
	case "grant":
		driver, err := control.Native()
		if err != nil {
			fail(w, 400, err.Error())
			return
		}
		if s.control != nil {
			s.control.Revoke()
		}
		token := randomHex(32)
		s.control = control.New(driver, token)
		jsonOut(w, 200, map[string]string{"token": token})
	case "revoke":
		if s.control != nil && s.control.RevokeToken(x.Token) {
			s.control = nil
		}
		jsonOut(w, 200, map[string]bool{"ok": true})
	case "renew":
		if s.control == nil || !s.control.Renew(x.Token) {
			fail(w, 403, "Remote control permission expired.")
			return
		}
		jsonOut(w, 200, map[string]bool{"ok": true})
	case "input":
		if s.control == nil {
			fail(w, 403, "Remote control was not granted.")
			return
		}
		if err := s.control.Input(x.Token, x.Event); err != nil {
			fail(w, 403, err.Error())
			return
		}
		jsonOut(w, 200, map[string]bool{"ok": true})
	default:
		fail(w, 400, "Unknown remote control action.")
	}
}
