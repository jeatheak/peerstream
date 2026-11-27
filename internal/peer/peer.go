package peer

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"crypto/tls"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"peerstream"
	"peerstream/internal/buildinfo"
	"peerstream/internal/control"
	"peerstream/internal/discovery"
	"peerstream/internal/protocol"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

var Version = buildinfo.Version

const localAddress = "127.0.0.1:47392"
const maxBody = 70 << 10

type Peer struct {
	Name          string    `json:"name"`
	Address       string    `json:"address"`
	Token         string    `json:"token,omitempty"`
	Role          string    `json:"role"`
	Method        string    `json:"method"`
	LastConnected time.Time `json:"lastConnected"`
}
type Config struct {
	Version               int     `json:"version"`
	DeviceName            string  `json:"deviceName"`
	RememberPeers         bool    `json:"rememberPeers"`
	Quality               string  `json:"quality"`
	LastRole              string  `json:"lastRole"`
	ResumeHosting         bool    `json:"resumeHosting"` // Legacy setting; always disabled.
	ReconnectGraceSeconds int     `json:"reconnectGraceSeconds"`
	ReconnectIndefinitely bool    `json:"reconnectIndefinitely"`
	DiscoveryEnabled      bool    `json:"discoveryEnabled"`
	StartWithoutDiscovery bool    `json:"startWithoutDiscovery"`
	DefaultNoPairing      bool    `json:"defaultNoPairing"`
	SignalingPort         *int    `json:"signalingPort"`
	BindInterface         *string `json:"bindInterface"`
	CameraID              string  `json:"cameraId"`
	MicrophoneID          string  `json:"microphoneId"`
	SpeakerID             string  `json:"speakerId"`
	Advanced              struct {
		SignalingPort int    `json:"signalingPort"`
		BindInterface string `json:"bindInterface"`
		RelayAddress  string `json:"relayAddress"`
	} `json:"advanced"`
	Peers   []Peer            `json:"peers"`
	Trusted map[string]string `json:"trusted,omitempty"`
}
type Event = protocol.Event
type eventQueue struct {
	mu        sync.Mutex
	next      uint64
	events    []Event
	changed   chan struct{}
	sessionID string
}

func newQueue(ids ...string) *eventQueue {
	q := &eventQueue{changed: make(chan struct{})}
	if len(ids) > 0 {
		q.sessionID = ids[0]
	}
	return q
}
func (q *eventQueue) addRouted(t, from, to string, payload json.RawMessage) {
	q.mu.Lock()
	defer q.mu.Unlock()
	q.next++
	q.events = append(q.events, Event{ID: q.next, Version: protocol.Version, SessionID: q.sessionID, Type: t, From: from, To: to, Payload: payload})
	if len(q.events) > 512 {
		q.events = q.events[len(q.events)-512:]
	}
	close(q.changed)
	q.changed = make(chan struct{})
}
func (q *eventQueue) add(t string, payload json.RawMessage) {
	q.addRouted(t, "", "", payload)
}
func (q *eventQueue) poll(ctx context.Context, since uint64) []Event {
	for {
		q.mu.Lock()
		out := protocol.PendingEvents(q.events, since)
		ch := q.changed
		q.mu.Unlock()
		if len(out) > 0 {
			return out
		}
		select {
		case <-ch:
		case <-ctx.Done():
			return []Event{}
		}
	}
}

type joinApprovalDecision struct {
	approved bool
	reason   string
}

type pendingJoinRequest struct {
	id       string
	name     string
	address  string
	clientID string
	ch       chan joinApprovalDecision
}

const maxGroupClients = 5

// groupClientLimitLocked returns how many joining clients a group room
// accepts. A lobby-only host does not take a participant slot.
func groupClientLimitLocked(s *session) int {
	if s != nil && s.lobbyOnly {
		return maxGroupClients + 1
	}
	return maxGroupClients
}

// groupParticipantCountLocked counts the participants that exchange media.
func groupParticipantCountLocked(s *session) int {
	if s == nil {
		return 0
	}
	if s.lobbyOnly {
		return len(s.peers)
	}
	return len(s.peers) + 1
}

type groupPeer struct {
	id, token, name, address string
	trustHash                string
	clientID                 string
	seq                      uint64
	queue                    *eventQueue
	lastSeen                 time.Time
}

type session struct {
	control                                            *control.Grant
	id, code, token, role, hostName, peerName, address string
	guestURL, guestCertFingerprint                     string
	expires                                            time.Time
	failures                                           int
	rejections                                         int
	pendingReq                                         *pendingJoinRequest
	connected                                          bool
	relay                                              bool
	disablePairing                                     bool
	groupMode                                          bool
	lobbyOnly                                          bool
	selfPeerID                                         string
	nextPeerSeq                                        uint64
	peers                                              map[string]*groupPeer
	lan, guestLan                                      net.Listener
	lanServer, guestServer                             *http.Server
	toLocal, toRemote                                  *eventQueue
	cancel                                             context.CancelFunc
	requestID                                          string
	peerAddress                                        string
	lastPeerSignal                                     time.Time
}
type App struct {
	pendingID        string
	readyMs          int64
	mu               sync.Mutex
	config           Config
	configPath       string
	warning          string
	session          *session
	lastLease        time.Time
	server           *http.Server
	client           *http.Client
	headless         bool
	trayActive       bool
	noDiscovery      bool
	localAddress     string
	lastSessionLease time.Time
	startedAt        time.Time
	operation        uint64
	discoveryMu      sync.Mutex
	discovery        *discovery.Service
	discoveryContext context.Context
	guestCert        *cachedCert
}

func defaults() Config {
	var c Config
	c.Version = 1
	c.DeviceName = "PeerStream on " + hostname()
	c.RememberPeers = true
	c.Quality = "automatic"
	c.ResumeHosting = false
	c.ReconnectGraceSeconds = 30
	c.DiscoveryEnabled = true
	c.Trusted = map[string]string{}
	return c
}
func hostname() string {
	h, _ := os.Hostname()
	if h == "" {
		return "this device"
	}
	return h
}
func configFile() string {
	dir, err := os.UserConfigDir()
	if err != nil {
		dir = "."
	}
	return filepath.Join(dir, "PeerStream", "config.json")
}
func New(headless bool) *App {
	a := &App{configPath: configFile(), config: defaults(), lastLease: time.Now(), client: &http.Client{Timeout: 30 * time.Second, Transport: &http.Transport{Proxy: nil}}, headless: headless, localAddress: localAddress, startedAt: time.Now()}
	b, err := os.ReadFile(a.configPath)
	if err == nil {
		c := defaults()
		if json.Unmarshal(b, &c) == nil && validConfig(c) {
			a.config = c
			for i := range a.config.Peers {
				if a.config.Peers[i].Role == "" {
					a.config.Peers[i].Role = "client"
				}
				if a.config.Peers[i].Method == "" {
					a.config.Peers[i].Method = "direct"
				}
			}
			if a.config.LastRole == "" && len(a.config.Trusted) > 0 {
				a.config.LastRole = "host"
			}
			if a.config.Trusted == nil {
				a.config.Trusted = map[string]string{}
			}
		} else {
			a.warning = "Settings could not be read; safe defaults are in use."
		}
	}
	a.config.ResumeHosting = false
	return a
}
func (a *App) saveLocked() error {
	b, err := json.MarshalIndent(a.config, "", "  ")
	if err != nil {
		return err
	}
	if err = os.MkdirAll(filepath.Dir(a.configPath), 0700); err != nil {
		return err
	}
	tmp := a.configPath + ".tmp"
	if err = os.WriteFile(tmp, b, 0600); err != nil {
		return err
	}
	return os.Rename(tmp, a.configPath)
}
func randomHex(n int) string {
	b := make([]byte, n)
	if _, err := rand.Read(b); err != nil {
		panic(err)
	}
	return hex.EncodeToString(b)
}
func code() string {
	b := make([]byte, 4)
	if _, err := rand.Read(b); err != nil {
		panic(err)
	}
	n := uint32(b[0])<<24 | uint32(b[1])<<16 | uint32(b[2])<<8 | uint32(b[3])
	return fmt.Sprintf("%06d", n%1000000)
}
func tokenHash(t string) string { h := sha256.Sum256([]byte(t)); return hex.EncodeToString(h[:]) }
func privateIP(preferred string) (string, error) {
	if preferred != "" {
		ip := net.ParseIP(preferred)
		if ip == nil || ip.IsLoopback() || ip.To4() == nil {
			return "", errors.New("configured interface must be a non-loopback IPv4 address")
		}
		return preferred, nil
	}
	// A UDP dial selects the default route without sending a packet.
	if route, err := net.DialTimeout("udp", "192.0.2.1:80", 100*time.Millisecond); err == nil {
		ip := route.LocalAddr().(*net.UDPAddr).IP.To4()
		_ = route.Close()
		if ip != nil && ip.IsPrivate() {
			return ip.String(), nil
		}
	}
	ifs, err := net.Interfaces()
	if err != nil {
		return "", err
	}
	for _, iface := range ifs {
		if iface.Flags&net.FlagUp == 0 || iface.Flags&net.FlagLoopback != 0 {
			continue
		}
		addrs, _ := iface.Addrs()
		for _, addr := range addrs {
			var ip net.IP
			switch v := addr.(type) {
			case *net.IPNet:
				ip = v.IP
			case *net.IPAddr:
				ip = v.IP
			}
			if ip4 := ip.To4(); ip4 != nil && (ip4.IsPrivate() || ip4.IsLinkLocalUnicast()) {
				return ip4.String(), nil
			}
		}
	}
	return "", errors.New("no usable LAN IPv4 address found")
}
func jsonOut(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}
func fail(w http.ResponseWriter, status int, msg string) {
	jsonOut(w, status, map[string]string{"error": msg})
}
func decode(w http.ResponseWriter, r *http.Request, v any) bool {
	if r.Method != "POST" {
		fail(w, 405, "This action requires POST.")
		return false
	}
	if !strings.HasPrefix(r.Header.Get("Content-Type"), "application/json") {
		fail(w, 415, "Expected JSON.")
		return false
	}
	r.Body = http.MaxBytesReader(w, r.Body, maxBody)
	d := json.NewDecoder(r.Body)
	d.DisallowUnknownFields()
	if err := d.Decode(v); err != nil {
		fail(w, 400, "Invalid request.")
		return false
	}
	var extra any
	if d.Decode(&extra) != io.EOF {
		fail(w, 400, "Invalid request.")
		return false
	}
	return true
}
func (a *App) localGuard(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		host := r.Host
		if host != a.localAddress {
			fail(w, 403, "Local address required.")
			return
		}
		if r.Method != "GET" && r.Method != "HEAD" {
			if r.Header.Get("Origin") != "http://"+a.localAddress || r.Header.Get("X-PeerStream") != "1" {
				fail(w, 403, "Local application request required.")
				return
			}
		}
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Referrer-Policy", "no-referrer")
		w.Header().Set("Content-Security-Policy", "default-src 'self'; img-src 'self' blob: data:; media-src 'self' blob:; connect-src 'self'; style-src 'self'; script-src 'self'; base-uri 'none'; frame-ancestors 'none'")
		next.ServeHTTP(w, r)
	})
}
func (a *App) localMux() http.Handler {
	m := http.NewServeMux()
	m.HandleFunc("/api/v1/health", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "GET" {
			fail(w, 405, "GET required.")
			return
		}
		a.mu.Lock()
		valid := validConfig(a.config)
		warning := a.warning
		var listener string
		var signalAge any
		var peerAddress string
		if a.session != nil {
			peerAddress = a.session.peerAddress
			if !a.session.lastPeerSignal.IsZero() {
				signalAge = time.Since(a.session.lastPeerSignal).Milliseconds()
			}
		}
		if a.session != nil {
			if a.session.relay {
				listener = "Appliance"
			} else if a.session.lan != nil {
				listener = "Listening"
			} else {
				listener = "Outbound only"
			}
		} else {
			listener = "Not hosting"
		}
		a.mu.Unlock()
		jsonOut(w, 200, map[string]any{"ok": true, "version": Version, "revision": buildinfo.Revision, "protocolVersion": protocol.Version, "configValid": valid && warning == "", "warning": warning, "listener": listener, "peerAddress": peerAddress, "peerSignalAgeMs": signalAge, "backendReadyMs": a.readyMs, "nativeControl": control.Available()})
	})
	m.HandleFunc("/api/v1/state", a.state)
	m.HandleFunc("/api/v1/lease", a.lease)
	m.HandleFunc("/api/v1/settings", a.settings)
	m.HandleFunc("/api/v1/session/start", a.start)
	m.HandleFunc("/api/v1/session/join", a.join)
	m.HandleFunc("/api/v1/session/respond", a.respondJoinRequest)
	m.HandleFunc("/api/v1/session/end", a.end)
	m.HandleFunc("/api/v1/signal", a.signal)
	m.HandleFunc("/api/v1/signals", a.signals)
	m.HandleFunc("/api/v1/peer/probe", a.probe)
	m.HandleFunc("/api/v1/discovery", a.discoveredHosts)
	m.HandleFunc("/api/v1/control", a.remoteControl)
	m.HandleFunc("/changelog.md", serveChangelog)
	sub, _ := fs.Sub(webAssets(), ".")
	m.Handle("/", http.FileServer(http.FS(sub)))
	return a.localGuard(m)
}

// serveChangelog returns the embedded release history for the "What's new" dialog.
func serveChangelog(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		fail(w, 405, "GET required.")
		return
	}
	w.Header().Set("Content-Type", "text/markdown; charset=utf-8")
	w.Header().Set("Cache-Control", "no-cache")
	_, _ = io.WriteString(w, peerstream.Changelog)
}

// assets is supplied by the thin executable to keep the server reusable.
var assets fs.FS

func SetAssets(f fs.FS) { assets = f }
func webAssets() fs.FS  { return assets }

func (a *App) Run(ctx context.Context, open bool) error {
	ln, err := net.Listen("tcp", a.localAddress)
	if err != nil {
		if existingInstance(a.localAddress) {
			if open {
				OpenBrowser("http://" + a.localAddress)
			}
			return nil
		}
		return err
	}
	ctx, cancelRun := context.WithCancel(ctx)
	defer cancelRun()
	if open {
		stopTray, active := startTray("http://"+ln.Addr().String(), cancelRun)
		a.trayActive = active
		defer stopTray()
	}
	a.startDiscovery(ctx)
	defer a.stopDiscovery()
	a.localAddress = ln.Addr().String()
	a.readyMs = time.Since(a.startedAt).Milliseconds()
	a.server = &http.Server{Handler: a.localMux(), ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 10 * time.Second, WriteTimeout: 35 * time.Second, IdleTimeout: 60 * time.Second}
	go func() { _ = a.server.Serve(ln) }()
	if open {
		OpenBrowser("http://" + a.localAddress)
	}
	tick := time.NewTicker(5 * time.Second)
	defer tick.Stop()
	for {
		select {
		case <-ctx.Done():
			a.close()
			return nil
		case <-tick.C:
			a.syncDiscovery()
			if a.housekeeping(time.Now()) {
				a.close()
				return nil
			}

		}
	}
}
func existingInstance(address string) bool {
	client := &http.Client{Timeout: time.Second}
	resp, err := client.Get("http://" + address + "/api/v1/health")
	if err != nil {
		return false
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return false
	}
	var result struct {
		OK      bool   `json:"ok"`
		Version string `json:"version"`
	}
	return json.NewDecoder(io.LimitReader(resp.Body, 512)).Decode(&result) == nil && result.OK && result.Version != ""
}
func (a *App) close() {
	a.mu.Lock()
	s := a.session
	if s != nil {
		clearPendingJoinLocked(s, "The host ended the waiting session.")
		broadcastGroupHangupLocked(s)
	}
	a.session = nil
	a.operation++
	a.pendingID = ""
	a.mu.Unlock()
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	if s != nil {
		if s.control != nil {
			s.control.Revoke()
		}
		s.toLocal.add("hangup", nil)
		if s.cancel != nil {
			s.cancel()
		}
		if s.role == "host" && !s.relay {
			s.toRemote.add("hangup", nil)
			if s.lanServer != nil {
				_ = s.lanServer.Shutdown(ctx)
			}
			if s.lan != nil {
				_ = s.lan.Close()
			}
			if s.guestServer != nil {
				_ = s.guestServer.Shutdown(ctx)
			}
			if s.guestLan != nil {
				_ = s.guestLan.Close()
			}
		} else {
			_ = a.remoteSignalWithContext(ctx, s, "hangup", nil)
		}
	}
	if a.server != nil {
		_ = a.server.Shutdown(ctx)
	}
}
func (a *App) state(w http.ResponseWriter, r *http.Request) {
	if r.Method != "GET" {
		fail(w, 405, "GET required.")
		return
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	settings := a.config
	settings.Trusted = nil
	response := map[string]any{"applicationStartedAtMs": a.startedAt.UnixMilli(), "version": Version, "revision": buildinfo.Revision, "protocolVersion": protocol.Version, "resumeHosting": false, "nativeControl": control.Available(), "discoveryLockedOff": a.noDiscovery, "settings": settings, "warning": a.warning, "session": nil}
	if s := a.session; s != nil {
		sessionMap := map[string]any{"sessionId": s.id, "role": s.role, "address": s.address, "code": s.code, "pairingRequired": !s.disablePairing, "groupMode": s.groupMode, "expires": s.expires, "connected": s.connected, "peerAddress": s.peerAddress, "peerName": s.peerName, "hostName": s.hostName}
		if s.groupMode {
			sessionMap["selfId"] = s.selfPeerID
			sessionMap["selfSeq"] = 0
			sessionMap["maxParticipants"] = maxGroupClients + 1
			sessionMap["lobbyOnly"] = s.lobbyOnly
			if s.role == "host" {
				sessionMap["peerCount"] = groupParticipantCountLocked(s)
				roster := a.groupRosterLocked(s)
				sessionMap["roster"] = roster
				peerList := make([]map[string]string, 0, len(s.peers))
				for _, p := range s.peers {
					peerList = append(peerList, map[string]string{"id": p.id, "name": p.name, "address": p.address})
				}
				sessionMap["peers"] = peerList
			}
		}
		if s.guestURL != "" {
			sessionMap["guestUrl"] = s.guestURL
			sessionMap["certFingerprint"] = s.guestCertFingerprint
		}
		if s.pendingReq != nil {
			sessionMap["pendingRequest"] = map[string]string{
				"requestId": s.pendingReq.id,
				"name":      s.pendingReq.name,
				"address":   s.pendingReq.address,
			}
		}
		response["session"] = sessionMap
	}
	jsonOut(w, 200, response)
}
func (a *App) lease(w http.ResponseWriter, r *http.Request) {
	var x struct {
		SessionID string `json:"sessionId"`
	}
	if !decode(w, r, &x) {
		return
	}
	a.mu.Lock()
	if a.session != nil && x.SessionID == a.session.id {
		a.lastSessionLease = time.Now()
	}
	a.lastLease = time.Now()
	a.mu.Unlock()
	jsonOut(w, 200, map[string]bool{"ok": true})
}
func (a *App) settings(w http.ResponseWriter, r *http.Request) {
	var x struct {
		Quality               string  `json:"quality"`
		DeviceName            string  `json:"deviceName"`
		RememberPeers         bool    `json:"rememberPeers"`
		CameraID              string  `json:"cameraId"`
		MicrophoneID          string  `json:"microphoneId"`
		SpeakerID             string  `json:"speakerId"`
		RelayAddress          string  `json:"relayAddress"`
		ResetPeers            bool    `json:"resetPeers"`
		ResumeHosting         bool    `json:"resumeHosting"`
		ReconnectGraceSeconds *int    `json:"reconnectGraceSeconds"`
		ReconnectIndefinitely *bool   `json:"reconnectIndefinitely"`
		DiscoveryEnabled      *bool   `json:"discoveryEnabled"`
		StartWithoutDiscovery *bool   `json:"startWithoutDiscovery"`
		DefaultNoPairing      *bool   `json:"defaultNoPairing"`
		SignalingPort         *int    `json:"signalingPort"`
		BindInterface         *string `json:"bindInterface"`
	}
	if !decode(w, r, &x) {
		return
	}
	x.DeviceName = strings.TrimSpace(x.DeviceName)
	if len(x.DeviceName) == 0 || len(x.DeviceName) > 60 {
		fail(w, 400, "Device name must be 1–60 characters.")
		return
	}
	if x.RelayAddress != "" {
		address, err := normalizeAddress(x.RelayAddress)
		if err != nil {
			fail(w, 400, "Enter a valid LAN IPv4 appliance address.")
			return
		}
		x.RelayAddress = address
	}
	a.mu.Lock()
	proposed := a.config
	if x.Quality != "" {
		proposed.Quality = x.Quality
	}
	proposed.CameraID, proposed.MicrophoneID, proposed.SpeakerID = x.CameraID, x.MicrophoneID, x.SpeakerID
	if x.SignalingPort != nil {
		proposed.Advanced.SignalingPort = *x.SignalingPort
	}
	if x.BindInterface != nil {
		proposed.Advanced.BindInterface = strings.TrimSpace(*x.BindInterface)
	}
	if x.ReconnectGraceSeconds != nil {
		proposed.ReconnectGraceSeconds = *x.ReconnectGraceSeconds
	}
	if x.ReconnectIndefinitely != nil {
		proposed.ReconnectIndefinitely = *x.ReconnectIndefinitely
	}
	if x.DiscoveryEnabled != nil {
		proposed.DiscoveryEnabled = *x.DiscoveryEnabled
	}
	if x.StartWithoutDiscovery != nil {
		proposed.StartWithoutDiscovery = *x.StartWithoutDiscovery
	}
	if x.DefaultNoPairing != nil {
		proposed.DefaultNoPairing = *x.DefaultNoPairing
	}
	if !validConfig(proposed) {
		a.mu.Unlock()
		fail(w, 400, "Check devices, LAN interface, signaling port (0–65535) and reconnect wait (5–300 seconds).")
		return
	}
	a.config.Advanced.SignalingPort = proposed.Advanced.SignalingPort
	a.config.Advanced.BindInterface = proposed.Advanced.BindInterface
	a.config.DeviceName = x.DeviceName
	a.config.RememberPeers = x.RememberPeers
	a.config.Quality = proposed.Quality
	a.config.CameraID = x.CameraID
	a.config.MicrophoneID = x.MicrophoneID
	a.config.SpeakerID = x.SpeakerID
	a.config.Advanced.RelayAddress = x.RelayAddress
	a.config.ResumeHosting = false
	a.config.ReconnectGraceSeconds = proposed.ReconnectGraceSeconds
	a.config.ReconnectIndefinitely = proposed.ReconnectIndefinitely
	a.config.DiscoveryEnabled = proposed.DiscoveryEnabled
	a.config.StartWithoutDiscovery = proposed.StartWithoutDiscovery
	a.config.DefaultNoPairing = proposed.DefaultNoPairing
	if x.ResetPeers || !x.RememberPeers {
		a.config.Peers = nil
		a.config.Trusted = map[string]string{}
	}
	err := a.saveLocked()
	if err == nil {
		a.warning = ""
	}
	a.mu.Unlock()
	a.syncDiscovery()
	if err != nil {
		fail(w, 500, "Settings could not be saved.")
		return
	}
	jsonOut(w, 200, map[string]bool{"ok": true})
}
func listenLANPort(ip string, port int, allowFallback bool) (net.Listener, error) {
	addr := net.JoinHostPort(ip, strconv.Itoa(port))
	var ln net.Listener
	var err error
	for attempt := 0; attempt < 12; attempt++ {
		ln, err = net.Listen("tcp", addr)
		if err == nil {
			return ln, nil
		}
		if port == 0 {
			break
		}
		// Previous PeerStream listeners drain for 500ms before closing; wait briefly so
		// rehosting preserves the same LAN and HTTPS guest ports across browser refreshes.
		time.Sleep(100 * time.Millisecond)
	}
	if allowFallback && port != 0 {
		return net.Listen("tcp", net.JoinHostPort(ip, "0"))
	}
	return nil, err
}

func (a *App) start(w http.ResponseWriter, r *http.Request) {
	var x struct {
		RequestID         string `json:"requestId"`
		DisablePairing    bool   `json:"disablePairing"`
		AllowBrowserGuest *bool  `json:"allowBrowserGuest"`
		GroupMode         bool   `json:"groupMode"`
		LobbyOnly         bool   `json:"lobbyOnly"`
	}
	if !decode(w, r, &x) {
		return
	}
	if x.LobbyOnly {
		x.GroupMode = true
	}
	allowBrowserGuest := x.AllowBrowserGuest == nil || *x.AllowBrowserGuest
	a.mu.Lock()
	if a.session != nil {
		a.mu.Unlock()
		fail(w, 409, "End the current session first.")
		return
	}

	a.operation++
	operation := a.operation
	a.pendingID = x.RequestID
	relayAddress := a.config.Advanced.RelayAddress
	name := a.config.DeviceName
	if relayAddress != "" {
		a.mu.Unlock()
		if x.GroupMode {
			fail(w, 400, "Group calls require direct desktop hosting (clear the signaling appliance address in Settings).")
			return
		}
		a.startRelay(w, r, relayAddress, name, operation, x.RequestID, x.DisablePairing)
		return
	}
	ip, err := privateIP(a.config.Advanced.BindInterface)
	port := a.config.Advanced.SignalingPort
	if port == 0 {
		port = 47393
	}
	a.mu.Unlock()
	if err != nil {
		fail(w, 503, "Could not find a usable LAN address. Check your network connection.")
		return
	}
	ln, err := listenLANPort(ip, port, port == 47393)
	if err != nil {
		fail(w, 503, "Could not start the host listener on this LAN. Check the selected interface and port.")
		return
	}
	s := &session{disablePairing: x.DisablePairing, groupMode: x.GroupMode, requestID: x.RequestID, id: randomHex(16), code: code(), role: "host", address: ln.Addr().String(), expires: time.Now().Add(5 * time.Minute), lan: ln, toLocal: newQueue(), toRemote: newQueue()}
	if s.groupMode {
		s.selfPeerID = "host"
		s.lobbyOnly = x.LobbyOnly
		s.peers = map[string]*groupPeer{}
	}
	if s.disablePairing {
		s.code = ""
	}
	m := http.NewServeMux()
	m.HandleFunc("/lan/v1/join", a.lanJoin)
	m.HandleFunc("/lan/v1/request-join", a.lanRequestJoin)
	m.HandleFunc("/lan/v1/signal", a.lanSignal)
	m.HandleFunc("/lan/v1/signals", a.lanSignals)
	m.HandleFunc("/lan/v1/health", func(w http.ResponseWriter, r *http.Request) { jsonOut(w, 200, map[string]bool{"ok": true}) })
	s.lanServer = &http.Server{Handler: m, ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 35 * time.Second, WriteTimeout: 35 * time.Second, IdleTimeout: 40 * time.Second}
	if allowBrowserGuest {
		if tlsCfg, fp, tlsErr := a.guestTLSConfig(ip); tlsErr == nil {
			guestPort := port + 1
			if guestPort > 65535 {
				guestPort = 0
			}
			rawGuestLn, gErr := listenLANPort(ip, guestPort, guestPort != 0)
			if gErr == nil {
				s.guestURL = "https://" + rawGuestLn.Addr().String()
				s.guestCertFingerprint = fp
				s.guestLan = tls.NewListener(rawGuestLn, tlsCfg)
				s.guestServer = &http.Server{Handler: a.guestHandler(), ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 35 * time.Second, WriteTimeout: 35 * time.Second, IdleTimeout: 40 * time.Second}
			}
		}
	}
	a.mu.Lock()
	if a.session != nil || operation != a.operation {
		a.mu.Unlock()
		_ = ln.Close()
		if s.guestLan != nil {
			_ = s.guestLan.Close()
		}
		fail(w, 409, "A session is already active.")
		return
	}
	s.toLocal.sessionID = s.id
	s.toRemote.sessionID = s.id
	a.session = s
	a.pendingID = ""
	a.lastSessionLease = time.Now()
	a.mu.Unlock()
	go func() { _ = s.lanServer.Serve(ln) }()
	if s.guestServer != nil && s.guestLan != nil {
		go func() { _ = s.guestServer.Serve(s.guestLan) }()
	}
	a.syncDiscovery()
	out := map[string]any{"sessionId": s.id, "address": s.address, "code": s.code, "pairingRequired": !s.disablePairing, "groupMode": s.groupMode, "expires": s.expires}
	if s.groupMode {
		out["selfId"] = "host"
		out["selfSeq"] = 0
		out["maxParticipants"] = maxGroupClients + 1
		out["lobbyOnly"] = s.lobbyOnly
	}
	if s.guestURL != "" {
		out["guestUrl"] = s.guestURL
		out["certFingerprint"] = s.guestCertFingerprint
	}
	jsonOut(w, 200, out)
}
func (a *App) startRelay(w http.ResponseWriter, r *http.Request, address, name string, operation uint64, requestID string, disablePairing bool) {
	startBody := map[string]any{"name": name}
	if disablePairing {
		startBody["disablePairing"] = true
	}
	body, _ := json.Marshal(startBody)
	ctx, cancel := context.WithTimeout(r.Context(), 8*time.Second)
	defer cancel()
	req, _ := http.NewRequestWithContext(ctx, "POST", "http://"+address+"/relay/v1/start", strings.NewReader(string(body)))
	req.Header.Set("Content-Type", "application/json")
	resp, err := a.client.Do(req)
	if err != nil {
		fail(w, 502, "Could not reach the signaling appliance. Check its address and network reachability.")
		return
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		fail(w, 502, "The signaling appliance is already hosting a session or could not start one.")
		return
	}
	var result struct {
		SessionID string    `json:"sessionId"`
		Token     string    `json:"token"`
		Code      string    `json:"code"`
		Expires   time.Time `json:"expires"`
	}
	if json.NewDecoder(io.LimitReader(resp.Body, 4096)).Decode(&result) != nil || !validHex(result.Token, 32) || !validHex(result.SessionID, 16) || (!disablePairing && (len(result.Code) != 6 || strings.Trim(result.Code, "0123456789") != "")) || (disablePairing && result.Code != "") {
		fail(w, 502, "The signaling appliance returned an invalid response.")
		return
	}
	s := &session{disablePairing: disablePairing, requestID: requestID, id: result.SessionID, token: result.Token, code: result.Code, role: "host", address: address, expires: result.Expires, relay: true, toLocal: newQueue(), toRemote: newQueue()}
	a.mu.Lock()
	if a.session != nil || a.operation != operation {
		a.mu.Unlock()
		go a.remoteSignal(s, "hangup", nil)
		fail(w, 409, "A session is already active.")
		return
	}
	s.toLocal.sessionID = s.id
	s.toRemote.sessionID = s.id
	a.session = s
	a.pendingID = ""
	a.lastSessionLease = time.Now()
	a.mu.Unlock()
	jsonOut(w, 200, map[string]any{"sessionId": s.id, "address": address, "code": result.Code, "pairingRequired": !disablePairing, "expires": result.Expires})
}
func (a *App) lanJoin(w http.ResponseWriter, r *http.Request) {
	var x struct {
		Code           string `json:"code"`
		Name           string `json:"name"`
		ReconnectToken string `json:"reconnectToken"`
		ClientID       string `json:"clientId"`
	}
	if !decode(w, r, &x) {
		return
	}
	clientID := sanitizeClientID(x.ClientID)
	a.mu.Lock()
	defer a.mu.Unlock()
	s := a.session
	if s == nil || s.role != "host" {
		fail(w, 404, "No session is waiting on this host.")
		return
	}
	if !s.groupMode && s.connected {
		fail(w, 409, "This session already has a peer.")
		return
	}
	if s.groupMode && len(s.peers) >= groupClientLimitLocked(s) && !willReplaceGroupPeerLocked(s, x.ReconnectToken, clientID) {
		fail(w, 409, "This group call is full (6 participants max).")
		return
	}
	if (!s.groupMode || len(s.peers) == 0) && !time.Now().Before(s.expires) {
		fail(w, 410, "The waiting session has expired. Ask the host to start a new session.")
		return
	}
	ok := s.disablePairing || (len(x.Code) == 6 && x.Code == s.code)
	if !ok && x.ReconnectToken != "" {
		_, ok = a.config.Trusted[tokenHash(x.ReconnectToken)]
	}
	if !ok {
		s.failures++
		if s.failures >= 5 {
			s.code = ""
			s.expires = time.Now().Add(-time.Second)
			clearPendingJoinLocked(s, "Too many failed pairing attempts expired the waiting session.")
			broadcastGroupHangupLocked(s)
			s.toLocal.add("expired", nil)
		}
		fail(w, 403, "Pairing failed. Check the code, or ask the host for a new session.")
		return
	}
	if s.groupMode {
		out := a.completeGroupJoinLocked(s, x.Name, remoteHost(r.RemoteAddr), x.ReconnectToken, clientID)
		jsonOut(w, 200, out)
		return
	}
	token, trust := a.completeHostPairLocked(s, x.Name, remoteHost(r.RemoteAddr), x.ReconnectToken)
	jsonOut(w, 200, map[string]any{"sessionId": s.id, "token": token, "hostName": a.config.DeviceName, "reconnectToken": trust})
}

func broadcastGroupHangupLocked(s *session) {
	if s == nil || !s.groupMode {
		return
	}
	for _, p := range s.peers {
		p.queue.add("hangup", nil)
	}
}

func sanitizePeerName(name string) string {
	clean := strings.TrimSpace(name)
	if len(clean) > 60 {
		clean = clean[:60]
	}
	if clean == "" {
		return "Peer"
	}
	return clean
}

func (a *App) groupRosterLocked(s *session) []map[string]any {
	roster := make([]map[string]any, 0, len(s.peers)+1)
	if !s.lobbyOnly {
		roster = append(roster, map[string]any{
			"id":   "host",
			"name": a.config.DeviceName,
			"seq":  0,
		})
	}
	peers := make([]*groupPeer, 0, len(s.peers))
	for _, p := range s.peers {
		peers = append(peers, p)
	}
	sort.Slice(peers, func(i, j int) bool { return peers[i].seq < peers[j].seq })
	for _, p := range peers {
		roster = append(roster, map[string]any{
			"id":      p.id,
			"name":    p.name,
			"address": p.address,
			"seq":     p.seq,
		})
	}
	return roster
}

func (a *App) broadcastGroupRosterLocked(s *session) {
	if s == nil || !s.groupMode {
		return
	}
	payload, _ := json.Marshal(map[string]any{"peers": a.groupRosterLocked(s)})
	s.toLocal.add("roster", payload)
	for _, p := range s.peers {
		p.queue.add("roster", payload)
	}
}

func sanitizeClientID(id string) string {
	clean := strings.TrimSpace(id)
	if len(clean) > 64 {
		clean = clean[:64]
	}
	return clean
}

func willReplaceGroupPeerLocked(s *session, incomingTrust, clientID string) bool {
	if s == nil {
		return false
	}
	if clientID != "" {
		for _, old := range s.peers {
			if old.clientID == clientID {
				return true
			}
		}
		return false
	}
	if incomingTrust != "" {
		th := tokenHash(incomingTrust)
		for _, old := range s.peers {
			if old.clientID == "" && old.trustHash == th {
				return true
			}
		}
	}
	return false
}

func (a *App) completeGroupJoinLocked(s *session, peerName, remoteAddr, incomingTrust, clientID string) map[string]any {
	cleanName := sanitizePeerName(peerName)
	trust := incomingTrust
	if trust == "" {
		trust = randomHex(32)
	}
	th := tokenHash(trust)
	for id, old := range s.peers {
		match := (clientID != "" && old.clientID == clientID) ||
			(clientID == "" && incomingTrust != "" && old.clientID == "" && old.trustHash == th)
		if match {
			delete(s.peers, id)
			leftPayload, _ := json.Marshal(map[string]string{"id": old.id, "name": old.name})
			s.toLocal.add("peer_left", leftPayload)
			for _, other := range s.peers {
				other.queue.add("peer_left", leftPayload)
			}
		}
	}
	s.nextPeerSeq++
	p := &groupPeer{
		id:        "p-" + randomHex(4),
		token:     randomHex(32),
		name:      cleanName,
		address:   remoteAddr,
		trustHash: th,
		clientID:  clientID,
		seq:       s.nextPeerSeq,
		queue:     newQueue(s.id),
		lastSeen:  time.Now(),
	}
	existing := make([]map[string]string, 0, len(s.peers)+1)
	if !s.lobbyOnly {
		existing = append(existing, map[string]string{"id": "host", "name": a.config.DeviceName})
	}
	for _, other := range s.peers {
		existing = append(existing, map[string]string{"id": other.id, "name": other.name, "address": other.address})
	}
	s.peers[p.id] = p
	s.connected = true
	s.lastPeerSignal = time.Now()
	if len(s.peers) >= groupClientLimitLocked(s) {
		clearPendingJoinLocked(s, "This group call is now full.")
	}
	if a.config.RememberPeers {
		a.rememberTrustLocked(th, cleanName)
		a.config.LastRole = "host"
		a.rememberPeerLocked(Peer{Name: cleanName, Address: remoteAddr, Role: "host", Method: "direct", LastConnected: time.Now()})
		_ = a.saveLocked()
	}
	payload, _ := json.Marshal(map[string]any{"id": p.id, "name": p.name, "address": p.address, "seq": p.seq})
	s.toLocal.add("peer_joined", payload)
	for id, other := range s.peers {
		if id != p.id {
			other.queue.add("peer_joined", payload)
		}
	}
	a.broadcastGroupRosterLocked(s)
	return map[string]any{
		"sessionId":       s.id,
		"token":           p.token,
		"hostName":        a.config.DeviceName,
		"reconnectToken":  trust,
		"groupMode":       true,
		"selfId":          p.id,
		"selfSeq":         p.seq,
		"maxParticipants": maxGroupClients + 1,
		"lobbyOnly":       s.lobbyOnly,
		"peers":           existing,
		"roster":          a.groupRosterLocked(s),
	}
}

func remoteHost(remoteAddr string) string {
	host, _, err := net.SplitHostPort(remoteAddr)
	if err == nil && host != "" {
		return host
	}
	return remoteAddr
}

func clearPendingJoinLocked(s *session, reason string) {
	if s == nil || s.pendingReq == nil {
		return
	}
	req := s.pendingReq
	s.pendingReq = nil
	select {
	case req.ch <- joinApprovalDecision{approved: false, reason: reason}:
	default:
	}
	s.toLocal.add("join_request_cleared", nil)
}

func (a *App) completeHostPairLocked(s *session, peerName, remoteAddr, incomingTrust string) (string, string) {
	clearPendingJoinLocked(s, "Another peer paired with the host.")
	s.connected = true
	s.lastPeerSignal = time.Now()
	s.peerAddress = remoteAddr
	s.code = ""
	s.token = randomHex(32)
	s.peerName = strings.TrimSpace(peerName)
	if len(s.peerName) > 60 {
		s.peerName = s.peerName[:60]
	}
	if s.peerName == "" {
		s.peerName = "Peer"
	}
	trust := incomingTrust
	if trust == "" {
		trust = randomHex(32)
	}
	if a.config.RememberPeers {
		a.rememberTrustLocked(tokenHash(trust), s.peerName)
		a.config.LastRole = "host"
		a.rememberPeerLocked(Peer{Name: s.peerName, Address: remoteAddr, Role: "host", Method: "direct", LastConnected: time.Now()})
		_ = a.saveLocked()
	}
	payload, _ := json.Marshal(map[string]string{"name": s.peerName, "address": s.peerAddress})
	s.toLocal.add("joined", payload)
	go a.syncDiscovery() // Withdraw after the session lock is released; do not delay negotiation.
	return s.token, trust
}
func normalizeAddress(v string) (string, error) {
	v = strings.TrimSpace(v)
	v = strings.TrimPrefix(v, "http://")
	if strings.Contains(v, "/") || strings.Contains(v, "@") || strings.Contains(v, "?") || strings.Contains(v, "#") {
		return "", errors.New("invalid address")
	}
	if !strings.Contains(v, ":") {
		v = net.JoinHostPort(v, "47393")
	}
	host, port, err := net.SplitHostPort(v)
	if err != nil {
		return "", err
	}
	ip := net.ParseIP(host)
	if ip == nil || ip.To4() == nil || ip.IsLoopback() || (!ip.IsPrivate() && !ip.IsLinkLocalUnicast()) {
		return "", errors.New("enter a LAN IPv4 address")
	}
	p, err := strconv.Atoi(port)
	if err != nil || p < 1 || p > 65535 {
		return "", errors.New("invalid port")
	}
	return net.JoinHostPort(ip.String(), port), nil
}
func (a *App) join(w http.ResponseWriter, r *http.Request) {
	var x struct {
		RequestID       string `json:"requestId"`
		Address         string `json:"address"`
		Code            string `json:"code"`
		ReconnectToken  string `json:"reconnectToken"`
		RequestApproval bool   `json:"requestApproval"`
	}
	if !decode(w, r, &x) {
		return
	}
	address, err := normalizeAddress(x.Address)
	if err != nil {
		fail(w, 400, "Enter the host's LAN address and port.")
		return
	}
	if !x.RequestApproval && x.ReconnectToken == "" && x.Code != "" && (len(x.Code) != 6 || strings.Trim(x.Code, "0123456789") != "") {
		fail(w, 400, "Enter the six-digit pairing code.")
		return
	}
	a.mu.Lock()
	if a.session != nil {
		a.mu.Unlock()
		fail(w, 409, "End the current session first.")
		return
	}

	a.operation++
	operation := a.operation
	a.pendingID = x.RequestID
	name := a.config.DeviceName
	a.mu.Unlock()
	endpoint := "/lan/v1/join"
	timeout := 8 * time.Second
	var body []byte
	if x.RequestApproval {
		endpoint = "/lan/v1/request-join"
		timeout = 30 * time.Second
		body, _ = json.Marshal(map[string]string{"name": name})
	} else {
		body, _ = json.Marshal(map[string]string{"code": x.Code, "name": name, "reconnectToken": x.ReconnectToken})
	}
	ctx, cancel := context.WithTimeout(r.Context(), timeout)
	defer cancel()
	req, _ := http.NewRequestWithContext(ctx, "POST", "http://"+address+endpoint, strings.NewReader(string(body)))
	req.Header.Set("Content-Type", "application/json")
	resp, err := a.client.Do(req)
	if err != nil {
		fail(w, 502, "Could not reach the host signaling port. Check that PeerStream is waiting there and both devices can reach each other.")
		return
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		var e struct {
			Error string `json:"error"`
		}
		_ = json.NewDecoder(io.LimitReader(resp.Body, 2048)).Decode(&e)
		if e.Error == "" {
			e.Error = "The host rejected the connection."
		}
		fail(w, resp.StatusCode, e.Error)
		return
	}
	var y struct {
		SessionID      string              `json:"sessionId"`
		Token          string              `json:"token"`
		HostName       string              `json:"hostName"`
		ReconnectToken string              `json:"reconnectToken"`
		GroupMode      bool                `json:"groupMode"`
		LobbyOnly      bool                `json:"lobbyOnly"`
		SelfID         string              `json:"selfId"`
		SelfSeq        uint64              `json:"selfSeq"`
		Peers          []map[string]string `json:"peers"`
		Roster         []map[string]any    `json:"roster"`
	}
	if json.NewDecoder(io.LimitReader(resp.Body, 16384)).Decode(&y) != nil || !validHex(y.Token, 32) || !validHex(y.SessionID, 16) {
		fail(w, 502, "The host returned an invalid pairing response.")
		return
	}
	s := &session{requestID: x.RequestID, id: y.SessionID, token: y.Token, role: "client", address: address, hostName: y.HostName, groupMode: y.GroupMode, selfPeerID: y.SelfID, connected: true, toLocal: newQueue(), toRemote: newQueue()}
	a.mu.Lock()
	if a.session != nil || a.operation != operation {
		a.mu.Unlock()
		go a.remoteSignal(s, "hangup", nil)
		fail(w, 409, "The connection was cancelled.")
		return
	}
	s.toLocal.sessionID = s.id
	s.toRemote.sessionID = s.id
	a.session = s
	a.pendingID = ""
	a.lastSessionLease = time.Now()
	if a.config.RememberPeers {
		method := "direct"
		if y.ReconnectToken == "" {
			method = "appliance"
		}
		p := Peer{Name: y.HostName, Address: address, Token: y.ReconnectToken, Role: "client", Method: method, LastConnected: time.Now()}
		peers := []Peer{p}
		for _, old := range a.config.Peers {
			if old.Address != address && len(peers) < 8 {
				peers = append(peers, old)
			}
		}
		a.config.Peers = peers
		a.config.LastRole = "client"
		_ = a.saveLocked()
	}
	a.mu.Unlock()
	out := map[string]any{"sessionId": s.id, "hostName": y.HostName, "address": address}
	if y.GroupMode {
		out["groupMode"] = true
		out["selfId"] = y.SelfID
		out["selfSeq"] = y.SelfSeq
		out["maxParticipants"] = maxGroupClients + 1
		out["peers"] = y.Peers
		out["roster"] = y.Roster
		out["lobbyOnly"] = y.LobbyOnly
	}
	jsonOut(w, 200, out)
}
func (a *App) end(w http.ResponseWriter, r *http.Request) {
	var x struct {
		SessionID string `json:"sessionId"`
		RequestID string `json:"requestId"`
	}
	if !decode(w, r, &x) {
		return
	}
	a.mu.Lock()
	s := a.session
	if s != nil && (x.SessionID == "" || x.SessionID != s.id) && (x.RequestID == "" || x.RequestID != s.requestID) {
		a.mu.Unlock()
		fail(w, 409, "The session changed. Reload before ending it.")
		return
	}
	if s == nil && a.pendingID != "" && x.RequestID != a.pendingID {
		a.mu.Unlock()
		fail(w, 409, "A newer operation is in progress.")
		return
	}
	if s != nil {
		clearPendingJoinLocked(s, "The host ended the waiting session.")
		broadcastGroupHangupLocked(s)
	}
	a.pendingID = ""
	a.operation++
	a.session = nil
	a.mu.Unlock()
	a.stopDetached(s)
	a.syncDiscovery()
	jsonOut(w, 200, map[string]bool{"ok": true})
}
func validSignal(t string) bool {
	switch t {
	case "offer", "answer", "candidate", "hangup", "restart":
		return true
	}
	return false
}
func (a *App) signal(w http.ResponseWriter, r *http.Request) {
	var x protocol.Signal
	if !decode(w, r, &x) {
		return
	}
	if x.Version != protocol.Version || !validSignal(x.Type) || len(x.Payload) > 65536 {
		fail(w, 400, "Invalid signal.")
		return
	}
	a.mu.Lock()
	s := a.session
	connected := s != nil && s.connected
	a.mu.Unlock()
	if !connected || !x.ValidFor(s.id) {
		fail(w, 409, "No peer is connected.")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 8*time.Second)
	defer cancel()
	if s.role == "host" && !s.relay {
		if s.groupMode {
			a.mu.Lock()
			if a.session == s && x.To != "" {
				if target := s.peers[x.To]; target != nil {
					target.queue.addRouted(x.Type, "host", target.id, x.Payload)
				}
			}
			a.mu.Unlock()
		} else {
			s.toRemote.add(x.Type, x.Payload)
		}
	} else if err := a.remoteSignalPacketWithContext(ctx, s, x.Type, x.To, x.Payload); err != nil {
		fail(w, 502, "Signaling could not reach the host. Try reconnecting.")
		return
	}
	jsonOut(w, 200, map[string]bool{"ok": true})
}
func (a *App) remoteSignal(s *session, t string, p json.RawMessage) error {
	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()
	return a.remoteSignalWithContext(ctx, s, t, p)
}
func (a *App) remoteSignalWithContext(ctx context.Context, s *session, t string, p json.RawMessage) error {
	return a.remoteSignalPacketWithContext(ctx, s, t, "", p)
}
func (a *App) remoteSignalPacketWithContext(ctx context.Context, s *session, t, to string, p json.RawMessage) error {
	b, _ := json.Marshal(protocol.Signal{Version: protocol.Version, SessionID: s.id, Type: t, To: to, Payload: p})
	req, _ := http.NewRequestWithContext(ctx, "POST", "http://"+s.address+"/lan/v1/signal", strings.NewReader(string(b)))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+s.token)
	resp, err := a.client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		return errors.New("signal rejected")
	}
	return nil
}
func (a *App) signals(w http.ResponseWriter, r *http.Request) {
	if r.Method != "GET" {
		fail(w, 405, "GET required.")
		return
	}
	since, _ := strconv.ParseUint(r.URL.Query().Get("since"), 10, 64)
	a.mu.Lock()
	s := a.session
	a.mu.Unlock()
	if s == nil {
		fail(w, 410, "The session ended or expired.")
		return
	}
	if r.URL.Query().Get("sessionId") != s.id || r.URL.Query().Get("version") != "1" {
		fail(w, 409, "The session changed. Start a new connection.")
		return
	}
	// Allow the remote 25-second idle poll to return before our proxy deadline.
	ctx, cancel := context.WithTimeout(r.Context(), 30*time.Second)
	defer cancel()
	if s.role == "host" && !s.relay {
		jsonOut(w, 200, s.toLocal.poll(ctx, since))
		return
	}
	req, _ := http.NewRequestWithContext(ctx, "GET", "http://"+s.address+"/lan/v1/signals?since="+strconv.FormatUint(since, 10)+"&sessionId="+s.id+"&version=1", nil)
	req.Header.Set("Authorization", "Bearer "+s.token)
	resp, err := a.client.Do(req)
	if err != nil {
		fail(w, 502, "Host signaling is unreachable.")
		return
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		w.WriteHeader(resp.StatusCode)
		_, _ = io.Copy(w, io.LimitReader(resp.Body, maxBody))
		return
	}
	events, err := readPollPage(resp.Body)
	if err != nil {
		fail(w, 502, "Host returned an invalid signaling response.")
		return
	}
	if s.role == "host" && s.relay {
		for _, event := range events {
			if event.Type == "joined" {
				a.mu.Lock()
				if a.session == s {
					s.connected = true
					s.code = ""
					var peer struct {
						Name string `json:"name"`
					}
					_ = json.Unmarshal(event.Payload, &peer)
					s.peerName = peer.Name
				}
				a.mu.Unlock()
			}
		}
	}
	jsonOut(w, http.StatusOK, events)
}

// Older hosts can return their entire queue. Forward whole events and let
// the next poll resume at the last delivered ID.
func readPollPage(body io.Reader) ([]Event, error) {
	// One valid event can expand up to sixfold through JSON string escaping.
	dec := json.NewDecoder(io.LimitReader(body, 8*maxBody))
	open, err := dec.Token()
	if err != nil || open != json.Delim('[') {
		return nil, errors.New("expected an event array")
	}
	events := []Event{}
	for dec.More() {
		var event Event
		if err := dec.Decode(&event); err != nil {
			return nil, err
		}
		events = append(events, event)
		if len(events) == protocol.PollBatchSize || dec.InputOffset() >= maxBody {
			return events, nil
		}
	}
	_, err = dec.Token()
	return events, err
}
func (a *App) authorized(r *http.Request, s *session) bool {
	if s == nil || s.role != "host" || !s.connected || s.token == "" {
		return false
	}
	actual := r.Header.Get("Authorization")
	expected := "Bearer " + s.token
	return subtle.ConstantTimeCompare([]byte(actual), []byte(expected)) == 1
}
func (a *App) authorizedPeerLocked(r *http.Request, s *session) *groupPeer {
	if s == nil || s.role != "host" || !s.groupMode {
		return nil
	}
	actual := r.Header.Get("Authorization")
	for _, p := range s.peers {
		if p.token != "" && subtle.ConstantTimeCompare([]byte(actual), []byte("Bearer "+p.token)) == 1 {
			p.lastSeen = time.Now()
			return p
		}
	}
	return nil
}
func (a *App) lanSignal(w http.ResponseWriter, r *http.Request) {
	var x protocol.Signal
	if !decode(w, r, &x) {
		return
	}
	a.mu.Lock()
	s := a.session
	if s != nil && s.groupMode {
		sender := a.authorizedPeerLocked(r, s)
		if sender == nil {
			a.mu.Unlock()
			fail(w, 401, "Session authorization failed.")
			return
		}
		if !x.ValidFor(s.id) {
			a.mu.Unlock()
			fail(w, 400, "Invalid signal.")
			return
		}
		s.lastPeerSignal = time.Now()
		if x.Type == "hangup" && (x.To == "" || x.To == "host") {
			delete(s.peers, sender.id)
			s.connected = len(s.peers) > 0
			if !s.connected {
				s.expires = time.Now().Add(5 * time.Minute)
			}
			payload, _ := json.Marshal(map[string]string{"id": sender.id, "name": sender.name})
			s.toLocal.add("peer_left", payload)
			for _, other := range s.peers {
				other.queue.add("peer_left", payload)
			}
			a.broadcastGroupRosterLocked(s)
			a.mu.Unlock()
			jsonOut(w, 200, map[string]bool{"ok": true})
			return
		}
		if x.To == "" || x.To == "host" {
			// A lobby-only host coordinates the room but never negotiates media.
			if !s.lobbyOnly {
				s.toLocal.addRouted(x.Type, sender.id, "host", x.Payload)
			}
		} else if target := s.peers[x.To]; target != nil {
			target.queue.addRouted(x.Type, sender.id, target.id, x.Payload)
		}
		a.mu.Unlock()
		jsonOut(w, 200, map[string]bool{"ok": true})
		return
	}
	ok := a.authorized(r, s)
	if ok {
		s.lastPeerSignal = time.Now()
	}
	a.mu.Unlock()
	if !ok {
		fail(w, 401, "Session authorization failed.")
		return
	}
	if !x.ValidFor(s.id) {
		fail(w, 400, "Invalid signal.")
		return
	}
	s.toLocal.add(x.Type, x.Payload)
	jsonOut(w, 200, map[string]bool{"ok": true})
}
func (a *App) lanSignals(w http.ResponseWriter, r *http.Request) {
	if r.Method != "GET" {
		fail(w, 405, "GET required.")
		return
	}
	a.mu.Lock()
	s := a.session
	var queue *eventQueue
	ok := false
	if s != nil && s.groupMode {
		if sender := a.authorizedPeerLocked(r, s); sender != nil {
			ok = true
			queue = sender.queue
			s.lastPeerSignal = time.Now()
		}
	} else {
		ok = a.authorized(r, s)
		if ok {
			s.lastPeerSignal = time.Now()
			queue = s.toRemote
		}
	}
	a.mu.Unlock()
	if !ok {
		fail(w, 401, "Session authorization failed.")
		return
	}
	if r.URL.Query().Get("sessionId") != s.id || r.URL.Query().Get("version") != "1" {
		fail(w, 409, "Stale signaling session.")
		return
	}
	since, _ := strconv.ParseUint(r.URL.Query().Get("since"), 10, 64)
	ctx, cancel := context.WithTimeout(r.Context(), 25*time.Second)
	defer cancel()
	jsonOut(w, 200, queue.poll(ctx, since))
}
func (a *App) probe(w http.ResponseWriter, r *http.Request) {
	var x struct {
		Address string `json:"address"`
	}
	if !decode(w, r, &x) {
		return
	}
	address, err := normalizeAddress(x.Address)
	if err != nil {
		fail(w, 400, "Enter a LAN IPv4 host address.")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 3*time.Second)
	defer cancel()
	req, _ := http.NewRequestWithContext(ctx, "GET", "http://"+address+"/lan/v1/health", nil)
	start := time.Now()
	resp, err := a.client.Do(req)
	if err != nil {
		fail(w, 502, "Peer signaling port unreachable. Possible causes include the host not running, an incorrect address, network isolation, or a firewall policy.")
		return
	}
	defer resp.Body.Close()
	jsonOut(w, 200, map[string]any{"reachable": resp.StatusCode == 200, "rttMs": time.Since(start).Milliseconds()})
}
func ListenAddress() string { return localAddress }
func LogError(err error) {
	if err != nil {
		log.Print(err)
	}
}
