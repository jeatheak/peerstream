// Package relay implements the optional headless, signaling-only LAN appliance.
package relay

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"peerstream/internal/protocol"
	"strconv"
	"strings"
	"sync"
	"time"
)

type event = protocol.Event
type queue struct {
	mu        sync.Mutex
	next      uint64
	items     []event
	changed   chan struct{}
	sessionID string
}

func newQueue() *queue { return &queue{changed: make(chan struct{})} }
func (q *queue) add(t string, p json.RawMessage) {
	q.mu.Lock()
	defer q.mu.Unlock()
	q.next++
	q.items = append(q.items, event{ID: q.next, Version: protocol.Version, SessionID: q.sessionID, Type: t, Payload: p})
	if len(q.items) > 128 {
		q.items = q.items[len(q.items)-128:]
	}
	close(q.changed)
	q.changed = make(chan struct{})
}
func (q *queue) poll(ctx context.Context, since uint64) []event {
	for {
		q.mu.Lock()
		out := protocol.PendingEvents(q.items, since)
		ch := q.changed
		q.mu.Unlock()
		if len(out) > 0 {
			return out
		}
		select {
		case <-ch:
		case <-ctx.Done():
			return []event{}
		}
	}
}
func random(n int) string {
	b := make([]byte, n)
	if _, err := rand.Read(b); err != nil {
		panic(err)
	}
	return hex.EncodeToString(b)
}
func pairCode() string {
	b := make([]byte, 4)
	if _, err := rand.Read(b); err != nil {
		panic(err)
	}
	n := uint32(b[0])<<24 | uint32(b[1])<<16 | uint32(b[2])<<8 | uint32(b[3])
	return strconv.FormatInt(int64(1000000+n%1000000), 10)[1:]
}
func out(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}
func fail(w http.ResponseWriter, status int, msg string) {
	out(w, status, map[string]string{"error": msg})
}
func decode(w http.ResponseWriter, r *http.Request, v any) bool {
	if r.Method != "POST" {
		fail(w, 405, "POST required.")
		return false
	}
	if !strings.HasPrefix(r.Header.Get("Content-Type"), "application/json") {
		fail(w, 415, "Expected JSON.")
		return false
	}
	r.Body = http.MaxBytesReader(w, r.Body, 70<<10)
	d := json.NewDecoder(r.Body)
	d.DisallowUnknownFields()
	if d.Decode(v) != nil {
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

type room struct {
	id, code, hostToken, guestToken, hostName, guestName string
	expires, lastActivity                                time.Time
	failures                                             int
	joined                                               bool
	disablePairing                                       bool
	toHost, toGuest                                      *queue
}
type Server struct {
	mu   sync.Mutex
	room *room
}

func New() *Server { return &Server{} }
func (s *Server) Handler() http.Handler {
	m := http.NewServeMux()
	m.HandleFunc("/lan/v1/health", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "GET" {
			fail(w, 405, "GET required.")
			return
		}
		s.mu.Lock()
		state := "idle"
		if s.room != nil {
			state = "waiting"
			if s.room.joined {
				state = "paired"
			}
		}
		s.mu.Unlock()
		out(w, 200, map[string]any{"ok": true, "protocolVersion": protocol.Version, "sessionState": state})
	})
	m.HandleFunc("/relay/v1/start", s.start)
	m.HandleFunc("/lan/v1/join", s.join)
	m.HandleFunc("/lan/v1/signal", s.signal)
	m.HandleFunc("/lan/v1/signals", s.signals)
	return m
}
func (s *Server) start(w http.ResponseWriter, r *http.Request) {
	var x struct {
		Name           string `json:"name"`
		DisablePairing bool   `json:"disablePairing"`
	}
	if !decode(w, r, &x) {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.room != nil {
		fail(w, 409, "The appliance is already hosting a session.")
		return
	}
	name := strings.TrimSpace(x.Name)
	if len(name) > 60 {
		name = name[:60]
	}
	if name == "" {
		name = "PeerStream host"
	}
	room := &room{disablePairing: x.DisablePairing, id: random(16), code: pairCode(), hostToken: random(32), hostName: name, expires: time.Now().Add(5 * time.Minute), lastActivity: time.Now(), toHost: newQueue(), toGuest: newQueue()}
	if room.disablePairing {
		room.code = ""
	}
	room.toHost.sessionID = room.id
	room.toGuest.sessionID = room.id
	s.room = room
	out(w, 200, map[string]any{"sessionId": room.id, "token": room.hostToken, "code": room.code, "expires": room.expires})
}
func (s *Server) join(w http.ResponseWriter, r *http.Request) {
	var x struct {
		Code           string `json:"code"`
		Name           string `json:"name"`
		ReconnectToken string `json:"reconnectToken"`
	}
	if !decode(w, r, &x) {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	room := s.room
	if room == nil {
		fail(w, 404, "No session is waiting on this appliance.")
		return
	}
	if room.joined {
		fail(w, 409, "This session already has a peer.")
		return
	}
	if !time.Now().Before(room.expires) {
		fail(w, 410, "The waiting session has expired.")
		return
	}
	if !room.disablePairing && (len(x.Code) != 6 || x.Code != room.code) {
		room.failures++
		if room.failures >= 5 {
			room.code = ""
			room.expires = time.Now().Add(-time.Second)
			room.toHost.add("expired", nil)
		}
		fail(w, 403, "Pairing failed. Check the code or ask for a new session.")
		return
	}
	room.joined = true
	room.lastActivity = time.Now()
	room.code = ""
	room.guestToken = random(32)
	room.guestName = strings.TrimSpace(x.Name)
	if len(room.guestName) > 60 {
		room.guestName = room.guestName[:60]
	}
	if room.guestName == "" {
		room.guestName = "Peer"
	}
	p, _ := json.Marshal(map[string]string{"name": room.guestName})
	room.toHost.add("joined", p)
	out(w, 200, map[string]string{"sessionId": room.id, "token": room.guestToken, "hostName": room.hostName})
}
func authorized(r *http.Request, room *room) (string, bool) {
	if room == nil {
		return "", false
	}
	actual := []byte(r.Header.Get("Authorization"))
	host := []byte("Bearer " + room.hostToken)
	guest := []byte("Bearer " + room.guestToken)
	if subtle.ConstantTimeCompare(actual, host) == 1 {
		return "host", true
	}
	if room.joined && subtle.ConstantTimeCompare(actual, guest) == 1 {
		return "guest", true
	}
	return "", false
}
func valid(t string) bool {
	switch t {
	case "offer", "answer", "candidate", "hangup", "restart":
		return true
	}
	return false
}
func (s *Server) signal(w http.ResponseWriter, r *http.Request) {
	var x protocol.Signal
	if !decode(w, r, &x) {
		return
	}
	if x.Version != protocol.Version || !valid(x.Type) || len(x.Payload) > 65536 {
		fail(w, 400, "Invalid signal.")
		return
	}
	s.mu.Lock()
	room := s.room
	role, ok := authorized(r, room)
	if !ok {
		s.mu.Unlock()
		fail(w, 401, "Session authorization failed.")
		return
	}
	if !x.ValidFor(room.id) {
		s.mu.Unlock()
		fail(w, 409, "Stale signaling session.")
		return
	}
	if !room.joined && x.Type != "hangup" {
		s.mu.Unlock()
		fail(w, 401, "Session authorization failed.")
		return
	}
	target := room.toHost
	if role == "host" {
		target = room.toGuest
	}
	target.add(x.Type, x.Payload)
	room.lastActivity = time.Now()
	if x.Type == "hangup" {
		go s.clearLater(room)
	}
	s.mu.Unlock()
	out(w, 200, map[string]bool{"ok": true})
}
func (s *Server) signals(w http.ResponseWriter, r *http.Request) {
	if r.Method != "GET" {
		fail(w, 405, "GET required.")
		return
	}
	s.mu.Lock()
	room := s.room
	role, ok := authorized(r, room)
	if !ok {
		s.mu.Unlock()
		fail(w, 401, "Session authorization failed.")
		return
	}
	if r.URL.Query().Get("sessionId") != room.id || r.URL.Query().Get("version") != "1" {
		s.mu.Unlock()
		fail(w, 409, "Stale signaling session.")
		return
	}
	target := room.toGuest
	if role == "host" {
		target = room.toHost
	}
	room.lastActivity = time.Now()
	s.mu.Unlock()
	since, _ := strconv.ParseUint(r.URL.Query().Get("since"), 10, 64)
	ctx, cancel := context.WithTimeout(r.Context(), 25*time.Second)
	defer cancel()
	out(w, 200, target.poll(ctx, since))
}
func (s *Server) clearLater(room *room) {
	time.Sleep(time.Second)
	s.mu.Lock()
	if s.room == room {
		s.room = nil
	}
	s.mu.Unlock()
}
func (s *Server) Run(ctx context.Context, address string) error {
	server := &http.Server{Addr: address, Handler: s.Handler(), ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 35 * time.Second, WriteTimeout: 35 * time.Second, IdleTimeout: 40 * time.Second}
	done := make(chan error, 1)
	go func() { done <- server.ListenAndServe() }()
	ticker := time.NewTicker(5 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			shutdown, cancel := context.WithTimeout(context.Background(), 3*time.Second)
			defer cancel()
			return server.Shutdown(shutdown)
		case err := <-done:
			if err == http.ErrServerClosed {
				return nil
			}
			return err
		case <-ticker.C:
			s.mu.Lock()
			room := s.room
			if room != nil && !room.joined && !time.Now().Before(room.expires) {
				room.toHost.add("expired", nil)
				go s.clearLater(room)
			} else if room != nil && room.joined && time.Since(room.lastActivity) > 6*time.Minute {
				s.room = nil
			}
			s.mu.Unlock()
		}
	}
}
