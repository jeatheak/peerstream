package peer

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func testSession(id string) *session {
	return &session{id: id, role: "host", connected: true, toLocal: newQueue(id), toRemote: newQueue(id)}
}
func TestClosedBrowserEndsOrphanedCall(t *testing.T) {
	a := New(false)
	now := time.Now()
	a.lastLease = now.Add(-61 * time.Second)
	a.lastSessionLease = a.lastLease
	a.session = testSession("old-session")
	if !a.housekeeping(now) {
		t.Fatal("orphaned call prevented shutdown")
	}
	if a.session != nil {
		t.Fatal("session retained")
	}
}
func TestOtherTabCannotKeepAbandonedMediaAlive(t *testing.T) {
	a := New(false)
	now := time.Now()
	a.lastLease = now
	a.lastSessionLease = now.Add(-61 * time.Second)
	a.session = testSession("old-session")
	if a.housekeeping(now) {
		t.Fatal("live UI should keep process alive")
	}
	if a.session != nil {
		t.Fatal("abandoned media retained")
	}
}
func TestActiveSessionLeaseKeepsCallAlive(t *testing.T) {
	a := New(false)
	now := time.Now()
	a.lastLease = now
	a.lastSessionLease = now
	a.session = testSession("active")
	if a.housekeeping(now) || a.session == nil {
		t.Fatal("active call stopped")
	}
}
func TestLocalStaleSignalAndHangupCannotAffectNewCall(t *testing.T) {
	a := New(false)
	a.session = testSession("current")
	w := postHandler(t, a.signal, `{"version":1,"sessionId":"old","type":"offer","payload":{"type":"offer","sdp":"stale"}}`)
	if w.Code != 409 {
		t.Fatalf("stale signal status %d", w.Code)
	}
	w = postHandler(t, a.end, `{"sessionId":"old"}`)
	if w.Code != 409 || a.session == nil {
		t.Fatal("stale end affected current session")
	}
	w = postHandler(t, a.signal, `{"version":2,"sessionId":"current","type":"offer"}`)
	if w.Code != 400 {
		t.Fatalf("version status %d", w.Code)
	}
	a.session.toRemote.mu.Lock()
	defer a.session.toRemote.mu.Unlock()
	if len(a.session.toRemote.events) != 0 {
		t.Fatal("stale signal queued")
	}
}
func TestExpiredCodeCannotBeUsedForReconnect(t *testing.T) {
	a := New(false)
	a.session = testSession("s")
	a.session.connected = false
	a.session.expires = time.Now().Add(-time.Second)
	a.config.Trusted[tokenHash("persistent-credential")] = "Client"
	w := joinRequest(a, `{"reconnectToken":"persistent-credential"}`)
	if w.Code != 410 {
		t.Fatal(w.Code)
	}
}
func TestRememberedHostCanReconnectWithoutNewCode(t *testing.T) {
	setIsolatedConfigDir(t)
	a := New(false)
	a.configPath = filepath.Join(t.TempDir(), "config.json")
	a.session = testSession("s")
	a.session.connected = false
	a.session.code = "654321"
	a.session.expires = time.Now().Add(time.Minute)
	for i := 0; i < 127; i++ {
		a.config.Trusted[tokenHash(fmt.Sprint(i))] = "Other device"
	}
	a.config.Trusted[tokenHash("persistent-credential")] = "Client"
	w := joinRequest(a, `{"name":"Client","reconnectToken":"persistent-credential"}`)
	if w.Code != 200 {
		t.Fatalf("reconnect status %d", w.Code)
	}
	var response map[string]any
	_ = json.Unmarshal(w.Body.Bytes(), &response)
	if response["reconnectToken"] != "persistent-credential" {
		t.Fatal("credential was unnecessarily rotated")
	}
	if len(a.config.Trusted) != 128 {
		t.Fatal("reconnecting a known device removed unrelated credentials")
	}
	a.rememberTrustLocked(tokenHash("new-device"), "New device")
	if len(a.config.Trusted) != 128 || a.config.Trusted[tokenHash("new-device")] != "New device" {
		t.Fatal("adding a device at capacity should replace a single credential")
	}
	if a.config.LastRole != "host" {
		t.Fatal("host role not remembered")
	}
	state := httptest.NewRecorder()
	a.state(state, httptest.NewRequest(http.MethodGet, "/api/v1/state", nil))
	var data map[string]any
	_ = json.Unmarshal(state.Body.Bytes(), &data)
	if data["resumeHosting"] != false {
		t.Fatal("returning host would start automatically")
	}
}
func TestSignalQueueHasSessionAndVersion(t *testing.T) {
	q := newQueue("session-one")
	q.add("offer", nil)
	events := q.poll(context.Background(), 0)
	if events[0].SessionID != "session-one" || events[0].Version != 1 {
		t.Fatal(events)
	}
}

// A delayed successful network response must not resurrect a cancelled operation.
func TestCancelledPairingResponseCannotReplaceNewOperation(t *testing.T) {
	a := New(false)
	entered, release := make(chan struct{}), make(chan struct{})
	a.client = &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
		if strings.HasSuffix(r.URL.Path, "/join") {
			close(entered)
			<-release
			body := fmt.Sprintf(`{"sessionId":%q,"token":%q,"hostName":"Remote"}`, randomHex(16), randomHex(32))
			return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(body)), Header: make(http.Header)}, nil
		}
		return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(`{}`)), Header: make(http.Header)}, nil
	})}
	done := make(chan *httptest.ResponseRecorder, 1)
	go func() { done <- postHandler(t, a.join, `{"address":"192.168.1.50","code":"123456","requestId":"old"}`) }()
	<-entered
	if w := postHandler(t, a.end, `{"requestId":"old"}`); w.Code != 200 {
		t.Fatal(w.Code)
	}
	a.mu.Lock()
	a.operation++
	a.pendingID = "new"
	a.mu.Unlock()
	if w := postHandler(t, a.end, `{"requestId":"old"}`); w.Code != 409 {
		t.Fatal("old cancellation accepted", w.Code)
	}
	close(release)
	if w := <-done; w.Code != 409 {
		t.Fatal("cancelled result accepted", w.Code)
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.session != nil || a.pendingID != "new" {
		t.Fatal("cancelled operation changed current state")
	}
}

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func TestCancelledBrowserSignalCancelsRemoteRequest(t *testing.T) {
	started := make(chan struct{})
	cancelled := make(chan struct{})
	remote := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// Consume the body so the server can observe a disconnected HTTP client.
		_, _ = io.Copy(io.Discard, r.Body)
		close(started)
		select {
		case <-r.Context().Done():
			close(cancelled)
		case <-time.After(3 * time.Second):
		}
	}))
	defer remote.Close()
	a := New(false)
	a.session = testSession("current")
	a.session.role = "client"
	a.session.address = strings.TrimPrefix(remote.URL, "http://")
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	r := httptest.NewRequest(http.MethodPost, "/api/v1/signal", strings.NewReader(`{"version":1,"sessionId":"current","type":"offer","payload":{"type":"offer"}}`)).WithContext(ctx)
	r.Header.Set("Content-Type", "application/json")
	done := make(chan struct{})
	go func() {
		a.signal(httptest.NewRecorder(), r)
		close(done)
	}()
	select {
	case <-started:
	case <-time.After(time.Second):
		t.Fatal("remote signal did not start")
	}
	cancel()
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("cancelled browser signal kept running")
	}
	select {
	case <-cancelled:
	case <-time.After(time.Second):
		t.Fatal("remote request did not receive cancellation")
	}
}

func TestRecoveryDiscoverySettingsAndLegacyAutoHostMigration(t *testing.T) {
	setIsolatedConfigDir(t)
	a := New(false)
	if a.config.ReconnectGraceSeconds != 30 || !a.config.DiscoveryEnabled || a.config.ResumeHosting {
		t.Fatal("unsafe defaults", a.config)
	}
	a.config.ResumeHosting = true
	a.config.LastRole = "host"
	a.config.Trusted["old-trust"] = "Peer"
	if err := a.saveLocked(); err != nil {
		t.Fatal(err)
	}
	migrated := New(false)
	if migrated.config.ResumeHosting {
		t.Fatal("legacy auto-host preference retained")
	}
	payload := `{"deviceName":"Test","rememberPeers":true,"reconnectGraceSeconds":45,"discoveryEnabled":false,"resumeHosting":true}`
	w := postHandler(t, migrated.settings, payload)
	if w.Code != 200 {
		t.Fatal(w.Code, w.Body.String())
	}
	loaded := New(false)
	if loaded.config.ReconnectGraceSeconds != 45 || loaded.config.DiscoveryEnabled || loaded.config.ResumeHosting {
		t.Fatal("settings not persisted safely", loaded.config)
	}
	for _, value := range []int{0, 4, 301} {
		w = postHandler(t, loaded.settings, fmt.Sprintf(`{"deviceName":"Test","rememberPeers":true,"reconnectGraceSeconds":%d}`, value))
		if w.Code != 400 {
			t.Fatal("accepted reconnect wait", value)
		}
	}
	loaded.startDiscovery(context.Background())
	defer loaded.stopDiscovery()
	if loaded.discovery != nil {
		t.Fatal("disabled discovery opened sockets")
	}
	w = postHandler(t, loaded.settings, `{"deviceName":"Test","rememberPeers":true,"discoveryEnabled":true}`)
	if w.Code != 200 || loaded.discovery == nil {
		t.Fatal("enabling discovery did not start the service")
	}
	w = postHandler(t, loaded.settings, `{"deviceName":"Test","rememberPeers":true,"discoveryEnabled":false}`)
	if w.Code != 200 || loaded.discovery != nil {
		t.Fatal("disabling discovery left the service running")
	}
}

func TestRemoteIdlePollHasDeadlineHeadroom(t *testing.T) {
	a := New(false)
	a.session = testSession("current")
	a.session.role = "client"
	a.session.address = "192.168.1.2:47393"
	a.client = &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
		deadline, ok := r.Context().Deadline()
		// The host holds an empty poll for 25s. The proxy must leave time for the
		// response to travel back rather than racing that normal idle response.
		if !ok || time.Until(deadline) < 29*time.Second {
			t.Fatal("proxy deadline races remote idle poll")
		}
		return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(`[]`)), Header: make(http.Header)}, nil
	})}
	w := httptest.NewRecorder()
	a.signals(w, httptest.NewRequest(http.MethodGet, "/api/v1/signals?since=0&sessionId=current&version=1", nil))
	if w.Code != 200 || strings.TrimSpace(w.Body.String()) != "[]" {
		t.Fatalf("idle poll: %d %s", w.Code, w.Body.String())
	}
}

func TestSignalProxyPagesLargeLegacyPolls(t *testing.T) {
	a := New(false)
	a.session = testSession("current")
	a.session.role = "client"
	a.session.address = "192.168.1.2:47393"
	payload, _ := json.Marshal(strings.Repeat("v", 40000))
	all := []Event{{ID: 1, Type: "offer", Payload: payload}, {ID: 2, Type: "answer", Payload: payload}, {ID: 3, Type: "restart"}}
	a.client = &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
		var remaining []Event
		switch r.URL.Query().Get("since") {
		case "0":
			remaining = all
		case "2":
			remaining = all[2:]
		default:
			t.Fatal("unexpected poll cursor")
		}
		data, _ := json.Marshal(remaining)
		return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(string(data)))}, nil
	})}
	var since uint64
	for _, want := range []int{2, 1} {
		w := httptest.NewRecorder()
		a.signals(w, httptest.NewRequest(http.MethodGet, fmt.Sprintf("/api/v1/signals?since=%d&sessionId=current&version=1", since), nil))
		var events []Event
		if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &events) != nil || len(events) != want {
			t.Fatalf("expected %d complete events after %d, got %d (HTTP %d)", want, since, len(events), w.Code)
		}
		for _, e := range events {
			since++
			if e.ID != since || string(e.Payload) != string(all[since-1].Payload) {
				t.Fatal("event skipped or truncated")
			}
		}
	}
}

func TestTrayKeepsProcessAliveButReleasesAbandonedCall(t *testing.T) {
	a := New(false)
	a.trayActive = true
	now := time.Now()
	a.lastLease = now.Add(-61 * time.Second)
	a.lastSessionLease = a.lastLease
	a.session = testSession("abandoned")
	if a.housekeeping(now) {
		t.Fatal("tray process exited")
	}
	if a.session != nil {
		t.Fatal("tray retained abandoned capture session")
	}
}

func TestIndefiniteReconnectAndStartWithoutDiscoverySettings(t *testing.T) {
	setIsolatedConfigDir(t)
	a := New(false)
	if a.config.ReconnectIndefinitely || a.config.StartWithoutDiscovery {
		t.Fatal("unexpected default flags", a.config)
	}
	w := postHandler(t, a.settings, `{"deviceName":"Corp Laptop","rememberPeers":true,"reconnectIndefinitely":true,"startWithoutDiscovery":true}`)
	if w.Code != 200 {
		t.Fatalf("settings failed: %d %s", w.Code, w.Body.String())
	}
	loaded := New(false)
	if !loaded.config.ReconnectIndefinitely || !loaded.config.StartWithoutDiscovery {
		t.Fatal("new flags not persisted", loaded.config)
	}
	loaded.startDiscovery(context.Background())
	defer loaded.stopDiscovery()
	if loaded.discovery != nil {
		t.Fatal("startWithoutDiscovery still opened mDNS sockets")
	}

	// Startup -no-discovery override prevents sockets even when config enables discovery.
	forced := New(false)
	w = postHandler(t, forced.settings, `{"deviceName":"Corp Laptop","rememberPeers":true,"discoveryEnabled":true,"startWithoutDiscovery":false}`)
	if w.Code != 200 {
		t.Fatal(w.Code, w.Body.String())
	}
	forced.SetNoDiscovery(true)
	forced.startDiscovery(context.Background())
	defer forced.stopDiscovery()
	if forced.discovery != nil {
		t.Fatal("SetNoDiscovery did not suppress mDNS sockets")
	}
	stateRec := httptest.NewRecorder()
	forced.state(stateRec, httptest.NewRequest(http.MethodGet, "/api/v1/state", nil))
	var statePayload map[string]any
	if err := json.Unmarshal(stateRec.Body.Bytes(), &statePayload); err != nil {
		t.Fatal(err)
	}
	if statePayload["discoveryLockedOff"] != true {
		t.Fatalf("expected discoveryLockedOff=true, got %#v", statePayload["discoveryLockedOff"])
	}
}

func TestDefaultNoPairingSettingPersistence(t *testing.T) {
	setIsolatedConfigDir(t)
	a := New(false)
	if a.config.DefaultNoPairing {
		t.Fatal("expected defaultNoPairing=false by default")
	}
	w := postHandler(t, a.settings, `{"deviceName":"Studio","rememberPeers":true,"defaultNoPairing":true}`)
	if w.Code != 200 {
		t.Fatalf("settings failed: %d %s", w.Code, w.Body.String())
	}
	loaded := New(false)
	if !loaded.config.DefaultNoPairing {
		t.Fatal("defaultNoPairing=true was not persisted")
	}
	w = postHandler(t, loaded.settings, `{"deviceName":"Studio","rememberPeers":true,"defaultNoPairing":false}`)
	if w.Code != 200 {
		t.Fatalf("settings failed: %d %s", w.Code, w.Body.String())
	}
	reloaded := New(false)
	if reloaded.config.DefaultNoPairing {
		t.Fatal("defaultNoPairing=false was not persisted")
	}
}
