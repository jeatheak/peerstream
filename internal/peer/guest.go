package peer

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/hex"
	"encoding/json"
	"io/fs"
	"math/big"
	"net"
	"net/http"
	"peerstream/internal/buildinfo"
	"strings"
	"time"
)

type cachedCert struct {
	ip          string
	cert        tls.Certificate
	fingerprint string
	expires     time.Time
}

func formatFingerprint(der []byte) string {
	sum := sha256.Sum256(der)
	raw := strings.ToUpper(hex.EncodeToString(sum[:]))
	var b strings.Builder
	for i := 0; i < len(raw); i += 2 {
		if i > 0 {
			b.WriteByte(':')
		}
		b.WriteString(raw[i : i+2])
	}
	return b.String()
}

func (a *App) guestTLSConfig(ip string) (*tls.Config, string, error) {
	a.mu.Lock()
	cached := a.guestCert
	a.mu.Unlock()
	if cached != nil && cached.ip == ip && time.Until(cached.expires) > 24*time.Hour {
		return &tls.Config{MinVersion: tls.VersionTLS12, Certificates: []tls.Certificate{cached.cert}}, cached.fingerprint, nil
	}
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return nil, "", err
	}
	serialLimit := new(big.Int).Lsh(big.NewInt(1), 128)
	serial, err := rand.Int(rand.Reader, serialLimit)
	if err != nil {
		return nil, "", err
	}
	now := time.Now()
	expires := now.Add(30 * 24 * time.Hour)
	tpl := &x509.Certificate{
		SerialNumber:          serial,
		Subject:               pkix.Name{CommonName: "PeerStream Local Host"},
		NotBefore:             now.Add(-time.Hour),
		NotAfter:              expires,
		KeyUsage:              x509.KeyUsageDigitalSignature,
		ExtKeyUsage:           []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
		DNSNames:              []string{"peerstream.local"},
		BasicConstraintsValid: true,
	}
	if parsed := net.ParseIP(ip); parsed != nil {
		tpl.IPAddresses = []net.IP{parsed}
	}
	derBytes, err := x509.CreateCertificate(rand.Reader, tpl, tpl, &key.PublicKey, key)
	if err != nil {
		return nil, "", err
	}
	tlsCert := tls.Certificate{
		Certificate: [][]byte{derBytes},
		PrivateKey:  key,
	}
	fp := formatFingerprint(derBytes)
	a.mu.Lock()
	a.guestCert = &cachedCert{ip: ip, cert: tlsCert, fingerprint: fp, expires: expires}
	a.mu.Unlock()
	return &tls.Config{MinVersion: tls.VersionTLS12, Certificates: []tls.Certificate{tlsCert}}, fp, nil
}

// guestHandler serves ONLY the browser UI assets and /lan/v1/* guest signaling.
// Host loopback control routes (/api/v1/*) are never exposed on the LAN listener.
func (a *App) guestHandler() http.Handler {
	m := http.NewServeMux()
	m.HandleFunc("/lan/v1/health", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet {
			fail(w, 405, "GET required.")
			return
		}
		jsonOut(w, 200, map[string]bool{"ok": true})
	})
	m.HandleFunc("/lan/v1/guest-info", a.guestInfo)
	m.HandleFunc("/lan/v1/join", a.lanJoin)
	m.HandleFunc("/lan/v1/request-join", a.lanRequestJoin)
	m.HandleFunc("/lan/v1/signal", a.lanSignal)
	m.HandleFunc("/lan/v1/signals", a.lanSignals)
	m.HandleFunc("/changelog.md", serveChangelog)

	var files http.Handler = http.NotFoundHandler()
	if sub, err := fs.Sub(webAssets(), "."); err == nil {
		files = http.FileServer(http.FS(sub))
	}
	m.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		if strings.HasPrefix(r.URL.Path, "/api/") {
			http.NotFound(w, r)
			return
		}
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			fail(w, 405, "GET required.")
			return
		}
		files.ServeHTTP(w, r)
	})

	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Referrer-Policy", "no-referrer")
		w.Header().Set("Content-Security-Policy", "default-src 'self'; img-src 'self' blob: data:; media-src 'self' blob:; connect-src 'self'; style-src 'self'; script-src 'self'; base-uri 'none'; frame-ancestors 'none'")
		m.ServeHTTP(w, r)
	})
}

func (a *App) guestInfo(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		fail(w, 405, "GET required.")
		return
	}
	a.mu.Lock()
	s := a.session
	hostName := a.config.DeviceName
	waiting := s != nil && s.role == "host" && !s.connected && time.Now().Before(s.expires)
	pairingRequired := true
	groupMode := false
	lobbyOnly := false
	peerCount := 0
	maxParticipants := 2
	fp := ""
	if s != nil {
		pairingRequired = !s.disablePairing
		fp = s.guestCertFingerprint
		if s.groupMode {
			groupMode = true
			lobbyOnly = s.lobbyOnly
			peerCount = groupParticipantCountLocked(s)
			maxParticipants = maxGroupClients + 1
			waiting = s.role == "host" && len(s.peers) < groupClientLimitLocked(s) && (len(s.peers) > 0 || time.Now().Before(s.expires))
		}
	}
	a.mu.Unlock()
	jsonOut(w, 200, map[string]any{
		"ok":              true,
		"guestMode":       true,
		"version":         Version,
		"revision":        buildinfo.Revision,
		"hostName":        hostName,
		"waiting":         waiting,
		"pairingRequired": pairingRequired,
		"certFingerprint": fp,
		"groupMode":       groupMode,
		"lobbyOnly":       lobbyOnly,
		"peerCount":       peerCount,
		"maxParticipants": maxParticipants,
	})
}

func (a *App) lanRequestJoin(w http.ResponseWriter, r *http.Request) {
	var x struct {
		Name     string `json:"name"`
		ClientID string `json:"clientId"`
	}
	if !decode(w, r, &x) {
		return
	}
	peerName := strings.TrimSpace(x.Name)
	if len(peerName) > 60 {
		peerName = peerName[:60]
	}
	if peerName == "" {
		peerName = "Peer"
	}
	clientID := sanitizeClientID(x.ClientID)
	remoteAddr := remoteHost(r.RemoteAddr)

	a.mu.Lock()
	s := a.session
	if s == nil || s.role != "host" {
		a.mu.Unlock()
		fail(w, 404, "No session is waiting on this host.")
		return
	}
	if !s.groupMode && s.connected {
		a.mu.Unlock()
		fail(w, 409, "This session already has a peer.")
		return
	}
	if s.groupMode && len(s.peers) >= groupClientLimitLocked(s) && !willReplaceGroupPeerLocked(s, "", clientID) {
		a.mu.Unlock()
		fail(w, 409, "This group call is full (6 participants max).")
		return
	}
	if (!s.groupMode || len(s.peers) == 0) && !time.Now().Before(s.expires) {
		a.mu.Unlock()
		fail(w, 410, "The waiting session has expired. Ask the host to start a new session.")
		return
	}
	if s.disablePairing {
		if s.groupMode {
			out := a.completeGroupJoinLocked(s, peerName, remoteAddr, "", clientID)
			a.mu.Unlock()
			jsonOut(w, 200, out)
			return
		}
		token, trust := a.completeHostPairLocked(s, peerName, remoteAddr, "")
		hostName := a.config.DeviceName
		a.mu.Unlock()
		jsonOut(w, 200, map[string]any{"sessionId": s.id, "token": token, "hostName": hostName, "reconnectToken": trust})
		return
	}
	if s.rejections >= 5 {
		a.mu.Unlock()
		fail(w, 403, "Too many declined connection requests. Ask the host for a new session.")
		return
	}
	if s.pendingReq != nil {
		a.mu.Unlock()
		fail(w, 409, "Another approval request is already waiting on the host.")
		return
	}
	req := &pendingJoinRequest{
		id:       randomHex(8),
		name:     peerName,
		address:  remoteAddr,
		clientID: clientID,
		ch:       make(chan joinApprovalDecision, 1),
	}
	s.pendingReq = req
	payload, _ := json.Marshal(map[string]string{
		"requestId": req.id,
		"name":      req.name,
		"address":   req.address,
	})
	s.toLocal.add("join_request", payload)
	a.mu.Unlock()

	completeApproved := func() {
		a.mu.Lock()
		if a.session != s || (!s.groupMode && s.connected) || ((!s.groupMode || len(s.peers) == 0) && !time.Now().Before(s.expires)) {
			a.mu.Unlock()
			fail(w, 410, "The waiting session has ended.")
			return
		}
		if s.groupMode {
			if len(s.peers) >= groupClientLimitLocked(s) && !willReplaceGroupPeerLocked(s, "", req.clientID) {
				a.mu.Unlock()
				fail(w, 409, "This group call is full (6 participants max).")
				return
			}
			out := a.completeGroupJoinLocked(s, req.name, req.address, "", req.clientID)
			a.mu.Unlock()
			jsonOut(w, 200, out)
			return
		}
		token, trust := a.completeHostPairLocked(s, req.name, req.address, "")
		hostName := a.config.DeviceName
		a.mu.Unlock()
		jsonOut(w, 200, map[string]any{"sessionId": s.id, "token": token, "hostName": hostName, "reconnectToken": trust})
	}

	timer := time.NewTimer(25 * time.Second)
	defer timer.Stop()
	select {
	case dec := <-req.ch:
		if !dec.approved {
			fail(w, 403, dec.reason)
			return
		}
		completeApproved()
	case <-timer.C:
		a.mu.Lock()
		if s.pendingReq == req {
			s.pendingReq = nil
			s.toLocal.add("join_request_cleared", nil)
			a.mu.Unlock()
			fail(w, 408, "Host did not respond in time. Try requesting again.")
			return
		}
		a.mu.Unlock()
		select {
		case dec := <-req.ch:
			if !dec.approved {
				fail(w, 403, dec.reason)
				return
			}
			completeApproved()
		default:
			fail(w, 408, "Host did not respond in time. Try requesting again.")
		}
	case <-r.Context().Done():
		a.mu.Lock()
		if s.pendingReq == req {
			s.pendingReq = nil
			s.toLocal.add("join_request_cleared", nil)
		}
		a.mu.Unlock()
	}
}

func (a *App) respondJoinRequest(w http.ResponseWriter, r *http.Request) {
	var x struct {
		RequestID string `json:"requestId"`
		Approve   bool   `json:"approve"`
	}
	if !decode(w, r, &x) {
		return
	}
	a.mu.Lock()
	s := a.session
	if s == nil || s.role != "host" || (s.connected && !s.groupMode) {
		a.mu.Unlock()
		fail(w, 409, "No waiting session.")
		return
	}
	req := s.pendingReq
	if req == nil || req.id != x.RequestID {
		a.mu.Unlock()
		fail(w, 404, "No pending connection request.")
		return
	}
	s.pendingReq = nil
	reason := ""
	if !x.Approve {
		s.rejections++
		reason = "The host declined the connection request."
		if s.rejections >= 5 {
			if !s.groupMode || len(s.peers) == 0 {
				s.code = ""
				s.expires = time.Now().Add(-time.Second)
				s.toLocal.add("expired", nil)
			}
			reason = "Too many declined connection requests. Ask the host for a new session."
		}
	}
	s.toLocal.add("join_request_cleared", nil)
	select {
	case req.ch <- joinApprovalDecision{approved: x.Approve, reason: reason}:
	default:
	}
	a.mu.Unlock()
	jsonOut(w, 200, map[string]bool{"ok": true})
}
