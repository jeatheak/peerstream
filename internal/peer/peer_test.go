package peer

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"testing/fstest"
	"time"
)

func joinRequest(a *App, body string) *httptest.ResponseRecorder {
	r := httptest.NewRequest(http.MethodPost, "/lan/v1/join", strings.NewReader(body))
	r.Header.Set("Content-Type", "application/json")
	w := httptest.NewRecorder()
	a.lanJoin(w, r)
	return w
}
func TestPairingIsOneUseAndLimited(t *testing.T) {
	a := New(false)
	a.configPath = filepath.Join(t.TempDir(), "config.json")
	a.session = &session{role: "host", id: randomHex(16), code: "123456", expires: time.Now().Add(time.Minute), toLocal: newQueue(), toRemote: newQueue()}
	for i := 0; i < 4; i++ {
		if got := joinRequest(a, `{"code":"000000","name":"Client"}`).Code; got != 403 {
			t.Fatalf("wrong code status %d", got)
		}
	}
	w := joinRequest(a, `{"code":"123456","name":"Client"}`)
	if w.Code != 200 {
		t.Fatalf("valid code status %d: %s", w.Code, w.Body.String())
	}
	var result map[string]any
	if err := json.Unmarshal(w.Body.Bytes(), &result); err != nil {
		t.Fatal(err)
	}
	if result["token"] == "" || result["reconnectToken"] == "" {
		t.Fatal("missing session credentials")
	}
	if got := joinRequest(a, `{"code":"123456","name":"Other"}`).Code; got != 409 {
		t.Fatalf("replay status %d", got)
	}
	if a.session.code != "" {
		t.Fatal("code was not invalidated")
	}
}
func TestPairingAttemptLimitAndExpiry(t *testing.T) {
	a := New(false)
	a.session = &session{role: "host", code: "123456", expires: time.Now().Add(time.Minute), toLocal: newQueue(), toRemote: newQueue()}
	for i := 0; i < 5; i++ {
		joinRequest(a, `{"code":"000000"}`)
	}
	if got := joinRequest(a, `{"code":"123456"}`).Code; got != 410 {
		t.Fatalf("expected expired after five attempts, got %d", got)
	}
}
func TestAddressValidation(t *testing.T) {
	valid := []string{"192.168.1.25", "10.0.0.2:5000", "172.16.2.8"}
	for _, x := range valid {
		if _, err := normalizeAddress(x); err != nil {
			t.Errorf("%s: %v", x, err)
		}
	}
	bad := []string{"127.0.0.1", "example.com", "http://10.0.0.2/path", "8.8.8.8", "10.0.0.2:99999"}
	for _, x := range bad {
		if _, err := normalizeAddress(x); err == nil {
			t.Errorf("accepted %s", x)
		}
	}
}
func TestEventQueueLongPoll(t *testing.T) {
	q := newQueue()
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	done := make(chan []Event, 1)
	go func() { done <- q.poll(ctx, 0) }()
	q.add("offer", json.RawMessage(`{"type":"offer"}`))
	select {
	case events := <-done:
		if len(events) != 1 || events[0].Type != "offer" || events[0].ID != 1 {
			t.Fatalf("events: %#v", events)
		}
	case <-ctx.Done():
		t.Fatal("long poll did not wake")
	}
}

func TestLocalControlRejectsCrossOrigin(t *testing.T) {
	a := New(false)
	h := a.localGuard(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(http.StatusNoContent) }))
	for _, origin := range []string{"", "http://malicious.example"} {
		r := httptest.NewRequest(http.MethodPost, "http://"+localAddress+"/api/v1/lease", strings.NewReader(`{}`))
		r.Host = localAddress
		r.Header.Set("Origin", origin)
		r.Header.Set("X-PeerStream", "1")
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		if w.Code != 403 {
			t.Fatalf("origin %q got status %d", origin, w.Code)
		}
	}
	r := httptest.NewRequest(http.MethodPost, "http://"+localAddress+"/api/v1/lease", strings.NewReader(`{}`))
	r.Host = localAddress
	r.Header.Set("Origin", "http://"+localAddress)
	r.Header.Set("X-PeerStream", "1")
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	if w.Code != 204 {
		t.Fatalf("same origin got status %d", w.Code)
	}
}

func TestLANSignalsRequireSessionToken(t *testing.T) {
	a := New(false)
	a.session = &session{role: "host", id: "session-id", connected: true, token: "session-token", toLocal: newQueue(), toRemote: newQueue()}
	body := `{"version":1,"sessionId":"session-id","type":"offer","payload":{"type":"offer","sdp":"small"}}`
	for _, token := range []string{"", "Bearer wrong"} {
		r := httptest.NewRequest(http.MethodPost, "/lan/v1/signal", strings.NewReader(body))
		r.Header.Set("Content-Type", "application/json")
		r.Header.Set("Authorization", token)
		w := httptest.NewRecorder()
		a.lanSignal(w, r)
		if w.Code != 401 {
			t.Fatalf("token %q got status %d", token, w.Code)
		}
	}
	r := httptest.NewRequest(http.MethodPost, "/lan/v1/signal", strings.NewReader(body))
	r.Header.Set("Content-Type", "application/json")
	r.Header.Set("Authorization", "Bearer session-token")
	w := httptest.NewRecorder()
	a.lanSignal(w, r)
	if w.Code != 200 {
		t.Fatalf("authorized signal status %d", w.Code)
	}
	events := a.session.toLocal.poll(context.Background(), 0)
	if len(events) != 1 || events[0].Type != "offer" {
		t.Fatalf("events: %#v", events)
	}
}

func TestCodeFreePairingIsExplicitOneUseAndExpires(t *testing.T) {
	for _, disabled := range []bool{false, true} {
		t.Run(fmt.Sprint(disabled), func(t *testing.T) {
			a := New(false)
			a.configPath = filepath.Join(t.TempDir(), "config.json")
			a.session = &session{role: "host", id: randomHex(16), code: "123456", disablePairing: disabled, expires: time.Now().Add(time.Minute), toLocal: newQueue(), toRemote: newQueue()}
			if disabled {
				a.session.code = ""
			}
			got := joinRequest(a, `{"code":"","name":"Client"}`).Code
			if disabled && got != 200 || !disabled && got != 403 {
				t.Fatalf("empty code status %d (disabled %v)", got, disabled)
			}
			if disabled && joinRequest(a, `{"code":""}`).Code != 409 {
				t.Fatal("accepted another guest")
			}
			a.mu.Lock()
			a.session.connected = false
			a.session.expires = time.Now().Add(-time.Second)
			a.mu.Unlock()
			if joinRequest(a, `{"code":""}`).Code != 410 {
				t.Fatal("accepted an expired session")
			}
		})
	}
}

func setIsolatedConfigDir(t *testing.T) {
	t.Helper()
	dir := t.TempDir()
	t.Setenv("XDG_CONFIG_HOME", dir)
	t.Setenv("APPDATA", dir)
}

func TestQualityPresetsPersistAndRejectUnknownValues(t *testing.T) {
	setIsolatedConfigDir(t)
	a := New(false)
	for _, quality := range []string{"low", "medium", "high", "automatic"} {
		w := postHandler(t, a.settings, fmt.Sprintf(`{"deviceName":"Test","rememberPeers":true,"quality":%q}`, quality))
		if w.Code != 200 {
			t.Fatal(w.Code, w.Body.String())
		}
		if New(false).config.Quality != quality {
			t.Fatal("quality not persisted", quality)
		}
	}
	w := postHandler(t, a.settings, `{"deviceName":"Test","quality":"invalid"}`)
	if w.Code != 400 || a.config.Quality != "automatic" {
		t.Fatal("invalid quality modified configuration")
	}
}

func TestChangelogServedOnLocalAndGuestHandlers(t *testing.T) {
	setIsolatedConfigDir(t)
	prev := assets
	assets = fstest.MapFS{"index.html": {Data: []byte("<html></html>")}}
	defer func() { assets = prev }()
	a := New(false)
	for name, handler := range map[string]http.Handler{"local": a.localMux(), "guest": a.guestHandler()} {
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, httptest.NewRequest(http.MethodGet, "http://"+localAddress+"/changelog.md", nil))
		if w.Code != 200 || !strings.Contains(w.Body.String(), "## [") || !strings.HasPrefix(w.Header().Get("Content-Type"), "text/markdown") {
			t.Fatalf("%s changelog: %d %q %q", name, w.Code, w.Header().Get("Content-Type"), w.Body.String())
		}
		w = httptest.NewRecorder()
		handler.ServeHTTP(w, httptest.NewRequest(http.MethodPost, "http://"+localAddress+"/changelog.md", nil))
		if w.Code == 200 {
			t.Fatalf("%s changelog accepted POST", name)
		}
	}
}
