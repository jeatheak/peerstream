package peer

import (
	"context"
	"crypto/tls"
	"crypto/x509"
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

func TestGuestTLSConfigGeneratesAndCachesECDSACert(t *testing.T) {
	a := New(false)
	cfg1, fp1, err := a.guestTLSConfig("192.168.1.42")
	if err != nil {
		t.Fatal(err)
	}
	if fp1 == "" || len(cfg1.Certificates) != 1 {
		t.Fatalf("invalid tls config: fp=%q certs=%d", fp1, len(cfg1.Certificates))
	}
	leaf, err := x509.ParseCertificate(cfg1.Certificates[0].Certificate[0])
	if err != nil {
		t.Fatal(err)
	}
	if len(leaf.IPAddresses) != 1 || leaf.IPAddresses[0].String() != "192.168.1.42" {
		t.Fatalf("unexpected IP SANs: %#v", leaf.IPAddresses)
	}
	cfg2, fp2, err := a.guestTLSConfig("192.168.1.42")
	if err != nil {
		t.Fatal(err)
	}
	if fp1 != fp2 || cfg1.Certificates[0].Certificate[0][0] != cfg2.Certificates[0].Certificate[0][0] {
		t.Fatal("expected cached certificate for identical IP")
	}
}

func TestGuestHTTPSHandlerIsolatesLoopbackAPIAndServesSignaling(t *testing.T) {
	oldAssets := assets
	SetAssets(fstest.MapFS{
		"index.html": {Data: []byte("<!doctype html><title>PeerStream</title>")},
		"app.js":     {Data: []byte("console.log('ok');")},
	})
	defer SetAssets(oldAssets)

	a := New(false)
	a.configPath = filepath.Join(t.TempDir(), "config.json")
	a.config.DeviceName = "Studio Desktop"
	a.session = &session{
		role:                 "host",
		id:                   randomHex(16),
		code:                 "654321",
		expires:              time.Now().Add(time.Minute),
		guestCertFingerprint: "AA:BB",
		toLocal:              newQueue(),
		toRemote:             newQueue(),
	}
	a.session.toLocal.sessionID = a.session.id
	a.session.toRemote.sessionID = a.session.id

	tlsCfg, _, err := a.guestTLSConfig("127.0.0.1")
	if err != nil {
		t.Fatal(err)
	}
	srv := httptest.NewUnstartedServer(a.guestHandler())
	srv.TLS = tlsCfg
	srv.StartTLS()
	defer srv.Close()

	client := &http.Client{Transport: &http.Transport{TLSClientConfig: &tls.Config{InsecureSkipVerify: true}}}

	resp, err := client.Get(srv.URL + "/")
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != 200 {
		t.Fatalf("GET / status %d", resp.StatusCode)
	}

	resp, err = client.Get(srv.URL + "/app.js")
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != 200 {
		t.Fatalf("GET /app.js status %d", resp.StatusCode)
	}

	resp, err = client.Get(srv.URL + "/lan/v1/guest-info")
	if err != nil {
		t.Fatal(err)
	}
	var info map[string]any
	_ = json.NewDecoder(resp.Body).Decode(&info)
	resp.Body.Close()
	if resp.StatusCode != 200 || info["hostName"] != "Studio Desktop" || info["waiting"] != true || info["pairingRequired"] != true {
		t.Fatalf("unexpected guest-info: %d %#v", resp.StatusCode, info)
	}
	if _, leaked := info["code"]; leaked {
		t.Fatal("guest-info leaked pairing code")
	}

	for _, blocked := range []string{"/api/v1/state", "/api/v1/settings", "/api/v1/control", "/api/v1/session/respond"} {
		resp, err = client.Get(srv.URL + blocked)
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		if resp.StatusCode != 404 {
			t.Fatalf("expected 404 for %s, got %d", blocked, resp.StatusCode)
		}
	}

	joinResp, err := client.Post(srv.URL+"/lan/v1/join", "application/json", strings.NewReader(`{"code":"654321","name":"Corp Edge"}`))
	if err != nil {
		t.Fatal(err)
	}
	var joined map[string]any
	_ = json.NewDecoder(joinResp.Body).Decode(&joined)
	joinResp.Body.Close()
	if joinResp.StatusCode != 200 || joined["token"] == "" {
		t.Fatalf("guest join failed: %d %#v", joinResp.StatusCode, joined)
	}

	sigReq, _ := http.NewRequest(http.MethodPost, srv.URL+"/lan/v1/signal", strings.NewReader(`{"version":1,"sessionId":"`+a.session.id+`","type":"offer","payload":{"type":"offer","sdp":"x"}}`))
	sigReq.Header.Set("Content-Type", "application/json")
	sigReq.Header.Set("Authorization", "Bearer "+joined["token"].(string))
	sigResp, err := client.Do(sigReq)
	if err != nil {
		t.Fatal(err)
	}
	sigResp.Body.Close()
	if sigResp.StatusCode != 200 {
		t.Fatalf("guest signal failed: %d", sigResp.StatusCode)
	}

	// stopDetached shuts down any attached guestServer cleanly.
	a.session.guestServer = &http.Server{}
	a.stopDetached(a.session)
}

func TestGuestApprovalRequestAndPersistentReconnect(t *testing.T) {
	setIsolatedConfigDir(t)
	prev := assets
	assets = fstest.MapFS{"index.html": {Data: []byte("<html><body>guest</body></html>")}}
	defer func() { assets = prev }()

	a := New(false)
	a.config.DeviceName = "Studio Desktop"
	a.session = &session{
		id:       "0123456789abcdef",
		role:     "host",
		code:     "123456",
		expires:  time.Now().Add(5 * time.Minute),
		toLocal:  newQueue(),
		toRemote: newQueue(),
	}
	a.session.toLocal.sessionID = a.session.id
	a.session.toRemote.sessionID = a.session.id

	tlsCfg, _, err := a.guestTLSConfig("127.0.0.1")
	if err != nil {
		t.Fatal(err)
	}
	srv := httptest.NewUnstartedServer(a.guestHandler())
	srv.TLS = tlsCfg
	srv.StartTLS()
	defer srv.Close()

	client := &http.Client{Transport: &http.Transport{TLSClientConfig: &tls.Config{InsecureSkipVerify: true}}}

	type joinResult struct {
		status int
		body   map[string]any
		err    error
	}
	resCh := make(chan joinResult, 1)
	go func() {
		resp, reqErr := client.Post(srv.URL+"/lan/v1/request-join", "application/json", strings.NewReader(`{"name":"Corp Edge"}`))
		if reqErr != nil {
			resCh <- joinResult{err: reqErr}
			return
		}
		var out map[string]any
		_ = json.NewDecoder(resp.Body).Decode(&out)
		resp.Body.Close()
		resCh <- joinResult{status: resp.StatusCode, body: out}
	}()

	var reqID string
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		a.mu.Lock()
		if a.session != nil && a.session.pendingReq != nil {
			reqID = a.session.pendingReq.id
		}
		a.mu.Unlock()
		if reqID != "" {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	if reqID == "" {
		t.Fatal("host did not receive pending join request")
	}

	for _, invalidID := range []string{"", "stale"} {
		w := postHandler(t, a.respondJoinRequest, `{"requestId":"`+invalidID+`","approve":true}`)
		if w.Code != http.StatusNotFound {
			t.Fatalf("mismatched approval request returned %d", w.Code)
		}
	}

	w := postHandler(t, a.respondJoinRequest, `{"requestId":"`+reqID+`","approve":true}`)
	if w.Code != 200 {
		t.Fatalf("respond approve failed: %d %s", w.Code, w.Body.String())
	}

	res := <-resCh
	if res.err != nil {
		t.Fatal(res.err)
	}
	trust, _ := res.body["reconnectToken"].(string)
	if res.status != 200 || res.body["token"] == "" || trust == "" {
		t.Fatalf("expected approved request-join 200 with tokens, got %d %#v", res.status, res.body)
	}

	// Simulate host starting a brand new waiting session after guest page refresh/end,
	// and verify the saved reconnectToken still pairs with no PIN.
	a.mu.Lock()
	a.session = &session{
		id:       "fedcba9876543210",
		role:     "host",
		code:     "999999",
		expires:  time.Now().Add(5 * time.Minute),
		toLocal:  newQueue(),
		toRemote: newQueue(),
	}
	a.session.toLocal.sessionID = a.session.id
	a.session.toRemote.sessionID = a.session.id
	a.mu.Unlock()

	rejoinResp, err := client.Post(srv.URL+"/lan/v1/join", "application/json", strings.NewReader(`{"name":"Corp Edge","reconnectToken":"`+trust+`"}`))
	if err != nil {
		t.Fatal(err)
	}
	var rejoined map[string]any
	_ = json.NewDecoder(rejoinResp.Body).Decode(&rejoined)
	rejoinResp.Body.Close()
	if rejoinResp.StatusCode != 200 || rejoined["token"] == "" {
		t.Fatalf("reconnect with saved token failed: %d %#v", rejoinResp.StatusCode, rejoined)
	}

	// Verify disablePairing allows /lan/v1/request-join immediately without blocking for approval.
	a.mu.Lock()
	a.session = &session{
		id:             "1111222233334444",
		role:           "host",
		disablePairing: true,
		expires:        time.Now().Add(5 * time.Minute),
		toLocal:        newQueue(),
		toRemote:       newQueue(),
	}
	a.session.toLocal.sessionID = a.session.id
	a.session.toRemote.sessionID = a.session.id
	a.mu.Unlock()

	directResp, err := client.Post(srv.URL+"/lan/v1/request-join", "application/json", strings.NewReader(`{"name":"Direct Browser"}`))
	if err != nil {
		t.Fatal(err)
	}
	var directOut map[string]any
	_ = json.NewDecoder(directResp.Body).Decode(&directOut)
	directResp.Body.Close()
	if directResp.StatusCode != 200 || directOut["token"] == "" {
		t.Fatalf("code-free request-join failed: %d %#v", directResp.StatusCode, directOut)
	}

	// Verify rejection returns 403 and 5 rejections expire the waiting session.
	a.mu.Lock()
	a.session = &session{
		id:       "5555666677778888",
		role:     "host",
		code:     "444444",
		expires:  time.Now().Add(5 * time.Minute),
		toLocal:  newQueue(),
		toRemote: newQueue(),
	}
	a.session.toLocal.sessionID = a.session.id
	a.session.toRemote.sessionID = a.session.id
	a.mu.Unlock()

	for i := 0; i < 5; i++ {
		rejCh := make(chan joinResult, 1)
		go func() {
			resp, reqErr := client.Post(srv.URL+"/lan/v1/request-join", "application/json", strings.NewReader(`{"name":"Unknown"}`))
			if reqErr != nil {
				rejCh <- joinResult{err: reqErr}
				return
			}
			var out map[string]any
			_ = json.NewDecoder(resp.Body).Decode(&out)
			resp.Body.Close()
			rejCh <- joinResult{status: resp.StatusCode, body: out}
		}()

		id := ""
		waitDeadline := time.Now().Add(3 * time.Second)
		for time.Now().Before(waitDeadline) {
			a.mu.Lock()
			if a.session != nil && a.session.pendingReq != nil {
				id = a.session.pendingReq.id
			}
			a.mu.Unlock()
			if id != "" {
				break
			}
			time.Sleep(10 * time.Millisecond)
		}
		if id == "" {
			t.Fatalf("attempt %d: host did not receive pending request", i+1)
		}
		rw := postHandler(t, a.respondJoinRequest, `{"requestId":"`+id+`","approve":false}`)
		if rw.Code != 200 {
			t.Fatalf("attempt %d: respond reject failed: %d %s", i+1, rw.Code, rw.Body.String())
		}
		rej := <-rejCh
		if rej.err != nil {
			t.Fatal(rej.err)
		}
		if rej.status != 403 {
			t.Fatalf("attempt %d: expected 403 on reject, got %d %#v", i+1, rej.status, rej.body)
		}
	}

	expiredResp, err := client.Post(srv.URL+"/lan/v1/request-join", "application/json", strings.NewReader(`{"name":"Unknown"}`))
	if err != nil {
		t.Fatal(err)
	}
	expiredResp.Body.Close()
	if expiredResp.StatusCode != 410 {
		t.Fatalf("expected 410 after 5 rejections, got %d", expiredResp.StatusCode)
	}
}

func TestGroupCallMultiClientSignalingAndLeave(t *testing.T) {
	setIsolatedConfigDir(t)
	prev := assets
	assets = fstest.MapFS{"index.html": {Data: []byte("<html><body>group</body></html>")}}
	defer func() { assets = prev }()

	a := New(false)
	a.config.DeviceName = "Studio Group Host"
	a.session = &session{
		id:         "abcd1234abcd5678",
		role:       "host",
		code:       "246810",
		groupMode:  true,
		selfPeerID: "host",
		peers:      map[string]*groupPeer{},
		expires:    time.Now().Add(5 * time.Minute),
		toLocal:    newQueue("abcd1234abcd5678"),
		toRemote:   newQueue("abcd1234abcd5678"),
	}

	tlsCfg, _, err := a.guestTLSConfig("127.0.0.1")
	if err != nil {
		t.Fatal(err)
	}
	srv := httptest.NewUnstartedServer(a.guestHandler())
	srv.TLS = tlsCfg
	srv.StartTLS()
	defer srv.Close()

	client := &http.Client{Transport: &http.Transport{TLSClientConfig: &tls.Config{InsecureSkipVerify: true}}}

	joinClient := func(name string) map[string]any {
		resp, err := client.Post(srv.URL+"/lan/v1/join", "application/json", strings.NewReader(`{"code":"246810","name":"`+name+`"}`))
		if err != nil {
			t.Fatal(err)
		}
		var out map[string]any
		_ = json.NewDecoder(resp.Body).Decode(&out)
		resp.Body.Close()
		if resp.StatusCode != 200 || out["groupMode"] != true || out["selfId"] == "" || out["token"] == "" {
			t.Fatalf("%s join failed: %d %#v", name, resp.StatusCode, out)
		}
		return out
	}

	c1 := joinClient("Client One")
	c2 := joinClient("Client Two")
	id1 := c1["selfId"].(string)
	id2 := c2["selfId"].(string)
	tok1 := c1["token"].(string)
	tok2 := c2["token"].(string)
	if id1 == id2 {
		t.Fatalf("expected distinct peer ids, got %q", id1)
	}

	// Client Two routes a direct WebRTC offer to Client One via host signaling relay.
	sigBody := `{"version":1,"sessionId":"abcd1234abcd5678","type":"offer","to":"` + id1 + `","payload":{"type":"offer","sdp":"v=0"}}`
	sigReq, _ := http.NewRequest(http.MethodPost, srv.URL+"/lan/v1/signal", strings.NewReader(sigBody))
	sigReq.Header.Set("Content-Type", "application/json")
	sigReq.Header.Set("Authorization", "Bearer "+tok2)
	sigResp, err := client.Do(sigReq)
	if err != nil {
		t.Fatal(err)
	}
	sigResp.Body.Close()
	if sigResp.StatusCode != 200 {
		t.Fatalf("peer-to-peer offer signal status %d", sigResp.StatusCode)
	}

	// Client Two polls its own queue and receives peer_joined + roster + Client Two's peer-to-peer signals cleanly.
	pollReq, _ := http.NewRequest(http.MethodGet, srv.URL+"/lan/v1/signals?since=0&sessionId=abcd1234abcd5678&version=1", nil)
	pollReq.Header.Set("Authorization", "Bearer "+tok1)
	pollResp, err := client.Do(pollReq)
	if err != nil {
		t.Fatal(err)
	}
	var c1Events []Event
	_ = json.NewDecoder(pollResp.Body).Decode(&c1Events)
	pollResp.Body.Close()
	hasPeerJoined := false
	hasOfferFrom2 := false
	for _, ev := range c1Events {
		if ev.Type == "peer_joined" {
			hasPeerJoined = true
		}
		if ev.Type == "offer" && ev.From == id2 {
			hasOfferFrom2 = true
		}
	}
	if len(c1Events) < 2 || !hasPeerJoined || !hasOfferFrom2 {
		t.Fatalf("unexpected c1 events: %#v", c1Events)
	}

	// Simulate Client One refreshing/reconnecting with the same reconnectToken without sending hangup first
	// (no clientId legacy behavior): host deduplicates the stale Client One peer and emits an authoritative roster.
	c1Trust := c1["reconnectToken"].(string)
	reconnResp, err := client.Post(srv.URL+"/lan/v1/join", "application/json", strings.NewReader(`{"name":"Client One","reconnectToken":"`+c1Trust+`"}`))
	if err != nil {
		t.Fatal(err)
	}
	var reconnOut map[string]any
	_ = json.NewDecoder(reconnResp.Body).Decode(&reconnOut)
	reconnResp.Body.Close()
	if reconnResp.StatusCode != 200 {
		t.Fatalf("rejoin failed: %d", reconnResp.StatusCode)
	}
	tok1New := reconnOut["token"].(string)
	id1New := reconnOut["selfId"].(string)
	a.mu.Lock()
	peerCountAfterRejoin := len(a.session.peers)
	_, oldStillPresent := a.session.peers[id1]
	_, newPresent := a.session.peers[id1New]
	a.mu.Unlock()
	if peerCountAfterRejoin != 2 || oldStillPresent || !newPresent {
		t.Fatalf("stale peer not deduplicated on reconnect: count=%d oldPresent=%v newPresent=%v", peerCountAfterRejoin, oldStillPresent, newPresent)
	}

	// Rejoined Client One sends hangup: room stays connected with Client Two, who receives peer_left and roster.
	byeReq, _ := http.NewRequest(http.MethodPost, srv.URL+"/lan/v1/signal", strings.NewReader(`{"version":1,"sessionId":"abcd1234abcd5678","type":"hangup"}`))
	byeReq.Header.Set("Content-Type", "application/json")
	byeReq.Header.Set("Authorization", "Bearer "+tok1New)
	byeResp, err := client.Do(byeReq)
	if err != nil {
		t.Fatal(err)
	}
	byeResp.Body.Close()

	poll2Req, _ := http.NewRequest(http.MethodGet, srv.URL+"/lan/v1/signals?since=0&sessionId=abcd1234abcd5678&version=1", nil)
	poll2Req.Header.Set("Authorization", "Bearer "+tok2)
	poll2Resp, err := client.Do(poll2Req)
	if err != nil {
		t.Fatal(err)
	}
	var c2Events []Event
	_ = json.NewDecoder(poll2Resp.Body).Decode(&c2Events)
	poll2Resp.Body.Close()
	hasPeerLeft := false
	hasFinalRoster := false
	for _, ev := range c2Events {
		if ev.Type == "peer_left" {
			hasPeerLeft = true
		}
		if ev.Type == "roster" {
			hasFinalRoster = true
		}
	}
	if !hasPeerLeft || !hasFinalRoster {
		t.Fatalf("expected peer_left and roster for c2, got %#v", c2Events)
	}

	// Two browser tabs sharing the same reconnectToken with distinct clientIds must NOT evict each other,
	// while reconnecting with the same clientId must cleanly replace only that tab's peer.
	joinTab := func(name, trustTok, cid string) map[string]any {
		resp, err := client.Post(srv.URL+"/lan/v1/join", "application/json", strings.NewReader(fmt.Sprintf(`{"name":%q,"reconnectToken":%q,"clientId":%q}`, name, trustTok, cid)))
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		if resp.StatusCode != 200 {
			t.Fatalf("tab join %s failed: %d", cid, resp.StatusCode)
		}
		var out map[string]any
		_ = json.NewDecoder(resp.Body).Decode(&out)
		return out
	}
	tabA := joinTab("Tab A", c1Trust, "tab-a-id")
	tabB := joinTab("Tab B", c1Trust, "tab-b-id")
	tabAReload := joinTab("Tab A Reload", c1Trust, "tab-a-id")
	a.mu.Lock()
	_, hasTabAOld := a.session.peers[tabA["selfId"].(string)]
	_, hasTabANew := a.session.peers[tabAReload["selfId"].(string)]
	_, hasTabB := a.session.peers[tabB["selfId"].(string)]
	a.mu.Unlock()
	if hasTabAOld || !hasTabANew || !hasTabB {
		t.Fatalf("clientId scoping failed: oldA=%v newA=%v b=%v", hasTabAOld, hasTabANew, hasTabB)
	}

	// Fill remaining slots (total 5 clients + 1 host = 6 max), then verify next distinct clientId gets 409.
	for i := 0; i < 2; i++ {
		_ = joinClient("Extra")
	}
	fullResp, err := client.Post(srv.URL+"/lan/v1/join", "application/json", strings.NewReader(`{"code":"246810","name":"Seventh","clientId":"seventh-tab"}`))
	if err != nil {
		t.Fatal(err)
	}
	fullResp.Body.Close()
	if fullResp.StatusCode != 409 {
		t.Fatalf("expected 409 when group room full (6 participants), got %d", fullResp.StatusCode)
	}
}

func TestLobbyOnlyGroupHostExcludesItselfFromMesh(t *testing.T) {
	setIsolatedConfigDir(t)
	a := New(false)
	a.config.DeviceName = "Lobby Host"
	a.session = &session{
		id:             "feed1234feed5678",
		role:           "host",
		disablePairing: true,
		groupMode:      true,
		lobbyOnly:      true,
		selfPeerID:     "host",
		peers:          map[string]*groupPeer{},
		expires:        time.Now().Add(5 * time.Minute),
		toLocal:        newQueue("feed1234feed5678"),
		toRemote:       newQueue("feed1234feed5678"),
	}
	tlsCfg, _, err := a.guestTLSConfig("127.0.0.1")
	if err != nil {
		t.Fatal(err)
	}
	srv := httptest.NewUnstartedServer(a.guestHandler())
	srv.TLS = tlsCfg
	srv.StartTLS()
	defer srv.Close()
	client := &http.Client{Transport: &http.Transport{TLSClientConfig: &tls.Config{InsecureSkipVerify: true}}}

	join := func(i int) (int, map[string]any) {
		resp, err := client.Post(srv.URL+"/lan/v1/join", "application/json", strings.NewReader(fmt.Sprintf(`{"name":"Guest %d","clientId":"tab-%d"}`, i, i)))
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		var out map[string]any
		_ = json.NewDecoder(resp.Body).Decode(&out)
		return resp.StatusCode, out
	}

	status, first := join(1)
	if status != 200 || first["lobbyOnly"] != true {
		t.Fatalf("lobby join failed: %d %#v", status, first)
	}
	for _, key := range []string{"roster", "peers"} {
		for _, item := range first[key].([]any) {
			if item.(map[string]any)["id"] == "host" {
				t.Fatalf("lobby-only host must not appear in %s: %#v", key, first[key])
			}
		}
	}

	// A signal addressed to the lobby host is accepted but never queued for host media negotiation.
	sigReq, _ := http.NewRequest(http.MethodPost, srv.URL+"/lan/v1/signal", strings.NewReader(`{"version":1,"sessionId":"feed1234feed5678","type":"offer","to":"host","payload":{"type":"offer","sdp":"v=0"}}`))
	sigReq.Header.Set("Content-Type", "application/json")
	sigReq.Header.Set("Authorization", "Bearer "+first["token"].(string))
	sigResp, err := client.Do(sigReq)
	if err != nil {
		t.Fatal(err)
	}
	sigResp.Body.Close()
	if sigResp.StatusCode != 200 {
		t.Fatalf("signal status %d", sigResp.StatusCode)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
	defer cancel()
	for _, ev := range a.session.toLocal.poll(ctx, 0) {
		if ev.Type == "offer" {
			t.Fatalf("lobby-only host received media signal: %#v", ev)
		}
	}

	// The host does not take a slot: six guests fit, the seventh is refused.
	for i := 2; i <= 6; i++ {
		if status, out := join(i); status != 200 {
			t.Fatalf("guest %d rejected: %d %#v", i, status, out)
		}
	}
	if status, _ := join(7); status != 409 {
		t.Fatalf("expected 409 for seventh lobby guest, got %d", status)
	}
	a.mu.Lock()
	count := groupParticipantCountLocked(a.session)
	a.mu.Unlock()
	if count != 6 {
		t.Fatalf("expected 6 participants, got %d", count)
	}
}
