package relay

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
)

func request(t *testing.T, url, token string, body any) (int, map[string]any) {
	t.Helper()
	b, _ := json.Marshal(body)
	r, _ := http.NewRequest(http.MethodPost, url, bytes.NewReader(b))
	r.Header.Set("Content-Type", "application/json")
	if token != "" {
		r.Header.Set("Authorization", "Bearer "+token)
	}
	resp, err := http.DefaultClient.Do(r)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	var data map[string]any
	_ = json.NewDecoder(resp.Body).Decode(&data)
	return resp.StatusCode, data
}
func poll(t *testing.T, url, token string) []event {
	t.Helper()
	r, _ := http.NewRequest(http.MethodGet, url, nil)
	r.Header.Set("Authorization", "Bearer "+token)
	resp, err := http.DefaultClient.Do(r)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		t.Fatalf("poll status %d", resp.StatusCode)
	}
	var events []event
	if err = json.NewDecoder(resp.Body).Decode(&events); err != nil {
		t.Fatal(err)
	}
	return events
}
func TestTwoOutboundClientsExchangeSignals(t *testing.T) {
	srv := httptest.NewServer(New().Handler())
	defer srv.Close()
	status, host := request(t, srv.URL+"/relay/v1/start", "", map[string]string{"name": "Host PC"})
	if status != 200 {
		t.Fatalf("start: %d %#v", status, host)
	}
	code := host["code"].(string)
	hostToken := host["token"].(string)
	status, guest := request(t, srv.URL+"/lan/v1/join", "", map[string]string{"code": code, "name": "Guest PC"})
	if status != 200 {
		t.Fatalf("join: %d %#v", status, guest)
	}
	guestToken := guest["token"].(string)
	if guest["hostName"] != "Host PC" {
		t.Fatalf("host name: %#v", guest)
	}
	events := poll(t, srv.URL+"/lan/v1/signals?since=0&version=1&sessionId="+host["sessionId"].(string), hostToken)
	if len(events) != 1 || events[0].Type != "joined" {
		t.Fatalf("join event: %#v", events)
	}
	status, _ = request(t, srv.URL+"/lan/v1/signal", guestToken, map[string]any{"version": 1, "sessionId": host["sessionId"], "type": "offer", "payload": map[string]string{"sdp": "test"}})
	if status != 200 {
		t.Fatalf("signal: %d", status)
	}
	events = poll(t, srv.URL+"/lan/v1/signals?since=1&version=1&sessionId="+host["sessionId"].(string), hostToken)
	if len(events) != 1 || events[0].Type != "offer" {
		t.Fatalf("offer event: %#v", events)
	}
	status, _ = request(t, srv.URL+"/lan/v1/join", "", map[string]string{"code": code, "name": "Third"})
	if status != 409 {
		t.Fatalf("second join: %d", status)
	}
	status, _ = request(t, srv.URL+"/lan/v1/signal", "wrong", map[string]any{"version": 1, "sessionId": host["sessionId"], "type": "answer", "payload": map[string]string{"sdp": "test"}})
	if status != 401 {
		t.Fatalf("unauthorized signal: %d", status)
	}
}
func TestRelayPairingAttemptLimit(t *testing.T) {
	srv := httptest.NewServer(New().Handler())
	defer srv.Close()
	_, host := request(t, srv.URL+"/relay/v1/start", "", map[string]string{"name": "Host"})
	for i := 0; i < 5; i++ {
		status, _ := request(t, srv.URL+"/lan/v1/join", "", map[string]string{"code": "000000"})
		if status != 403 {
			t.Fatalf("attempt %d: %d", i, status)
		}
	}
	status, _ := request(t, srv.URL+"/lan/v1/join", "", map[string]string{"code": host["code"].(string)})
	if status != 410 {
		t.Fatalf("expired code: %d", status)
	}
}

func TestCodeFreeRelayStillAllowsOnlyOneGuest(t *testing.T) {
	srv := httptest.NewServer(New().Handler())
	defer srv.Close()
	status, host := request(t, srv.URL+"/relay/v1/start", "", map[string]any{"name": "Host", "disablePairing": true})
	if status != 200 || host["code"] != "" {
		t.Fatal("code-free start", status, host)
	}
	status, guest := request(t, srv.URL+"/lan/v1/join", "", map[string]string{"code": "", "name": "Guest"})
	if status != 200 || guest["token"] == "" {
		t.Fatal("code-free join", status, guest)
	}
	status, _ = request(t, srv.URL+"/lan/v1/join", "", map[string]string{"code": ""})
	if status != 409 {
		t.Fatal("another guest accepted", status)
	}
}
