package peer

import (
	"encoding/hex"
	"encoding/json"
	"errors"
	"net"
	"time"
)

const leaseTimeout = 60 * time.Second

// SetListenAddress is intended for isolated instances and release validation.
// The control server always remains on loopback.
func (a *App) SetListenAddress(address string) error {
	host, _, err := net.SplitHostPort(address)
	if err != nil || net.ParseIP(host) == nil || !net.ParseIP(host).IsLoopback() {
		return errors.New("UI listen address must be a loopback IP and port")
	}
	a.localAddress = address
	return nil
}

// SetNoDiscovery forces mDNS network discovery off for the process lifetime.
func (a *App) SetNoDiscovery(disabled bool) {
	a.mu.Lock()
	a.noDiscovery = disabled
	a.mu.Unlock()
}

func (a *App) housekeeping(now time.Time) bool {
	a.mu.Lock()
	uiIdle := now.Sub(a.lastLease) > leaseTimeout
	s := a.session
	if s != nil && s.role == "host" && s.groupMode {
		for id, p := range s.peers {
			if now.Sub(p.lastSeen) > 75*time.Second {
				delete(s.peers, id)
				s.connected = len(s.peers) > 0
				if !s.connected {
					s.expires = now.Add(5 * time.Minute)
				}
				payload, _ := json.Marshal(map[string]string{"id": p.id, "name": p.name})
				s.toLocal.add("peer_left", payload)
				for _, other := range s.peers {
					other.queue.add("peer_left", payload)
				}
				a.broadcastGroupRosterLocked(s)
			}
		}
	}
	abandoned := s != nil && (uiIdle || now.Sub(a.lastSessionLease) > leaseTimeout)
	expired := s != nil && s.role == "host" && ((!s.groupMode && !s.connected) || (s.groupMode && len(s.peers) == 0)) && !now.Before(s.expires)
	if abandoned || expired {
		clearPendingJoinLocked(s, "The waiting session expired.")
		broadcastGroupHangupLocked(s)
		a.session = nil
		a.operation++
		if expired {
			s.toLocal.add("expired", nil)
		} else {
			s.toLocal.add("hangup", nil)
		}
	}
	shouldExit := uiIdle && a.session == nil && !a.headless && !a.trayActive
	a.mu.Unlock()
	if abandoned || expired {
		a.stopDetached(s)
	}
	return shouldExit
}

func (a *App) stopDetached(s *session) {
	if s == nil {
		return
	}
	if s.control != nil {
		s.control.Revoke()
	}
	s.toLocal.add("hangup", nil)
	if s.role == "host" && !s.relay {
		s.toRemote.add("hangup", nil)
		if s.lanServer != nil {
			go func() { time.Sleep(500 * time.Millisecond); _ = s.lanServer.Close() }()
		}
		if s.guestServer != nil {
			go func() { time.Sleep(500 * time.Millisecond); _ = s.guestServer.Close() }()
		}
	} else {
		go a.remoteSignal(s, "hangup", nil)
	}
	if s.cancel != nil {
		s.cancel()
	}
}

const maxTrustedDevices = 128

func (a *App) rememberTrustLocked(hash, name string) {
	trusted := a.config.Trusted
	if _, known := trusted[hash]; !known && len(trusted) >= maxTrustedDevices {
		// The persisted map has no recency information. Make room for one new device.
		for old := range trusted {
			delete(trusted, old)
			break
		}
	}
	trusted[hash] = name
}

func (a *App) rememberPeerLocked(p Peer) {
	peers := []Peer{p}
	for _, old := range a.config.Peers {
		if !(old.Address == p.Address && old.Role == p.Role) && len(peers) < 8 {
			peers = append(peers, old)
		}
	}
	a.config.Peers = peers
}

func validConfig(c Config) bool {
	if c.Version != 1 || len(c.DeviceName) == 0 || len(c.DeviceName) > 60 || !validQuality(c.Quality) || len(c.CameraID) > 512 || len(c.MicrophoneID) > 512 || len(c.SpeakerID) > 512 {
		return false
	}
	if c.ReconnectGraceSeconds < 5 || c.ReconnectGraceSeconds > 300 {
		return false
	}
	if c.Advanced.SignalingPort < 0 || c.Advanced.SignalingPort > 65535 {
		return false
	}
	if c.Advanced.BindInterface != "" {
		ip := net.ParseIP(c.Advanced.BindInterface)
		if ip == nil || ip.To4() == nil || !ip.IsPrivate() {
			return false
		}
	}
	if c.Advanced.RelayAddress != "" {
		if _, err := normalizeAddress(c.Advanced.RelayAddress); err != nil {
			return false
		}
	}
	if len(c.Peers) > 8 || len(c.Trusted) > maxTrustedDevices {
		return false
	}
	for _, p := range c.Peers {
		if len(p.Name) > 60 || len(p.Address) > 128 || len(p.Token) > 128 {
			return false
		}
	}
	return true
}

func validHex(value string, bytes int) bool {
	if len(value) != 2*bytes {
		return false
	}
	_, err := hex.DecodeString(value)
	return err == nil
}

func validQuality(value string) bool {
	switch value {
	case "automatic", "low", "medium", "high":
		return true
	}
	return false
}
