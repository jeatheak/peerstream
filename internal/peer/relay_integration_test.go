package peer

import (
	"encoding/json"
	"net"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"peerstream/internal/relay"
	"strings"
	"testing"
	"time"
)

func postHandler(t *testing.T, handler http.HandlerFunc, body string) *httptest.ResponseRecorder {
	t.Helper()
	r := httptest.NewRequest(http.MethodPost, "/", strings.NewReader(body))
	r.Header.Set("Content-Type", "application/json")
	w := httptest.NewRecorder()
	handler(w, r)
	return w
}
func eventsHandler(t *testing.T, a *App, since string) []Event {
	t.Helper()
	r := httptest.NewRequest(http.MethodGet, "/api/v1/signals?since="+since+"&sessionId="+a.session.id+"&version=1", nil)
	w := httptest.NewRecorder()
	a.signals(w, r)
	if w.Code != 200 {
		t.Fatalf("signals %d: %s", w.Code, w.Body.String())
	}
	var events []Event
	if err := json.Unmarshal(w.Body.Bytes(), &events); err != nil {
		t.Fatal(err)
	}
	return events
}
func TestApplianceDesktopEndToEnd(t *testing.T) {
	ip, err := privateIP("")
	if err != nil {
		t.Skip("no LAN interface")
	}
	ln, err := net.Listen("tcp", net.JoinHostPort(ip, "0"))
	if err != nil {
		t.Skipf("cannot bind LAN: %v", err)
	}
	srv := httptest.NewUnstartedServer(relay.New().Handler())
	srv.Listener = ln
	srv.Start()
	defer srv.Close()
	address := ln.Addr().String()
	host := New(false)
	host.configPath = filepath.Join(t.TempDir(), "host.json")
	host.config.Advanced.RelayAddress = address
	guest := New(false)
	guest.configPath = filepath.Join(t.TempDir(), "guest.json")
	started := postHandler(t, host.start, `{}`)
	if started.Code != 200 {
		t.Fatalf("start %d: %s", started.Code, started.Body.String())
	}
	var startedData struct {
		Code string `json:"code"`
	}
	if err = json.Unmarshal(started.Body.Bytes(), &startedData); err != nil {
		t.Fatal(err)
	}
	joined := postHandler(t, guest.join, `{"address":"`+address+`","code":"`+startedData.Code+`"}`)
	if joined.Code != 200 {
		t.Fatalf("join %d: %s", joined.Code, joined.Body.String())
	}
	events := eventsHandler(t, host, "0")
	if len(events) != 1 || events[0].Type != "joined" {
		t.Fatalf("joined events: %#v", events)
	}
	if !host.session.connected {
		t.Fatal("host did not update connected state")
	}
	offer := postHandler(t, guest.signal, `{"version":1,"sessionId":"`+guest.session.id+`","type":"offer","payload":{"type":"offer","sdp":"test"}}`)
	if offer.Code != 200 {
		t.Fatalf("offer %d: %s", offer.Code, offer.Body.String())
	}
	events = eventsHandler(t, host, "1")
	if len(events) != 1 || events[0].Type != "offer" {
		t.Fatalf("host signals: %#v", events)
	}
	answer := postHandler(t, host.signal, `{"version":1,"sessionId":"`+host.session.id+`","type":"answer","payload":{"type":"answer","sdp":"test"}}`)
	if answer.Code != 200 {
		t.Fatalf("answer %d: %s", answer.Code, answer.Body.String())
	}
	events = eventsHandler(t, guest, "0")
	if len(events) != 1 || events[0].Type != "answer" {
		t.Fatalf("guest signals: %#v", events)
	}
	// Process termination uses shutdown, which must notify the appliance
	// before exiting so its single room is available after the hangup drain.
	host.close()
	guest.close()
	// The appliance retains the hangup for one second so the peer can poll it.
	deadline := time.Now().Add(3 * time.Second)
	for {
		response, err := http.Get(srv.URL + "/lan/v1/health")
		if err != nil {
			t.Fatal(err)
		}
		var health struct {
			SessionState string `json:"sessionState"`
		}
		err = json.NewDecoder(response.Body).Decode(&health)
		response.Body.Close()
		if err != nil {
			t.Fatal(err)
		}
		if health.SessionState == "idle" {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("process exit did not notify appliance")
		}
		time.Sleep(20 * time.Millisecond)
	}
	restarted := postHandler(t, host.start, `{}`)
	if restarted.Code != 200 {
		t.Fatalf("shutdown did not release appliance room: %d", restarted.Code)
	}
	host.close()
}
