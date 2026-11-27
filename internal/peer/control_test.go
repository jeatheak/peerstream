package peer

import (
	"net/http"
	"net/http/httptest"
	"peerstream/internal/control"
	"strings"
	"testing"
	"time"
)

type inputRecorder struct{ events []control.Event }

func (d *inputRecorder) Apply(e control.Event) error { d.events = append(d.events, e); return nil }
func TestNativeControlRequiresOwnerAndGrant(t *testing.T) {
	d := &inputRecorder{}
	a := &App{session: &session{id: "call", requestID: "owner", connected: true, control: control.New(d, "permission")}}
	defer a.session.control.Revoke()
	request := func(body string) int {
		w := httptest.NewRecorder()
		r := httptest.NewRequest("POST", "/api/v1/control", strings.NewReader(body))
		r.Header.Set("Content-Type", "application/json")
		a.remoteControl(w, r)
		return w.Code
	}
	for _, body := range []string{
		`{"sessionId":"call","action":"input","token":"permission","event":{"kind":"move"}}`,
		`{"sessionId":"old","requestId":"owner","action":"input","token":"permission","event":{"kind":"move"}}`,
		`{"sessionId":"call","requestId":"other","action":"revoke","token":"permission"}`,
	} {
		if request(body) != http.StatusConflict {
			t.Fatal("non-owner operation accepted")
		}
	}
	if len(d.events) != 0 {
		t.Fatal("unauthorized input reached driver")
	}
	a.session.groupMode = true
	if request(`{"sessionId":"call","requestId":"owner","action":"renew","token":"permission"}`) != http.StatusConflict {
		t.Fatal("group call accepted a native control operation")
	}
	a.session.groupMode = false
	if request(`{"sessionId":"call","requestId":"owner","action":"input","token":"old","event":{"kind":"move"}}`) != 403 {
		t.Fatal("stale token accepted")
	}
	if request(`{"sessionId":"call","requestId":"owner","action":"input","token":"permission","event":{"kind":"key","code":"ControlLeft","down":true}}`) != 200 {
		t.Fatal("owner input failed")
	}
	a.session.control.Revoke()
	if len(d.events) != 2 || d.events[1].Down {
		t.Fatal("revocation did not release key")
	}
	if request(`{"sessionId":"call","requestId":"owner","action":"renew","token":"permission"}`) != 403 {
		t.Fatal("revoked grant renewed")
	}
}
func TestNativeControlIsLoopbackOnly(t *testing.T) {
	a := &App{localAddress: localAddress}
	for _, origin := range []string{"", "http://evil.example"} {
		r := httptest.NewRequest("POST", "http://"+localAddress+"/api/v1/control", strings.NewReader(`{}`))
		r.Header.Set("Content-Type", "application/json")
		r.Header.Set("Origin", origin)
		r.Header.Set("X-PeerStream", "1")
		w := httptest.NewRecorder()
		a.localMux().ServeHTTP(w, r)
		if w.Code != 403 {
			t.Fatal("cross-origin native endpoint accessible")
		}
	}
}

func TestSessionCleanupRevokesNativeInput(t *testing.T) {
	for _, name := range []string{"end", "abandon", "shutdown"} {
		t.Run(name, func(t *testing.T) {
			d := &inputRecorder{}
			g := control.New(d, "permission")
			defer g.Revoke()
			_ = g.Input("permission", control.Event{Kind: "key", Code: "ShiftLeft", Down: true})
			a := &App{session: &session{id: "call", requestID: "owner", role: "host", connected: true, toLocal: newQueue(), toRemote: newQueue(), control: g}}
			switch name {
			case "end":
				r := httptest.NewRequest("POST", "/api/v1/session/end", strings.NewReader(`{"sessionId":"call","requestId":"owner"}`))
				r.Header.Set("Content-Type", "application/json")
				w := httptest.NewRecorder()
				a.end(w, r)
				if w.Code != 200 {
					t.Fatal(w.Code)
				}
			case "abandon":
				a.housekeeping(time.Now())
			case "shutdown":
				a.close()
			}
			if g.Renew("permission") || len(d.events) != 2 || d.events[1].Down {
				t.Fatal("session cleanup retained native permission or held input")
			}
		})
	}
}
