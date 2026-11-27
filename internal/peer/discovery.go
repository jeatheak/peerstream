package peer

import (
	"context"
	"net/http"
	"peerstream/internal/discovery"
	"time"
)

func (a *App) startDiscovery(ctx context.Context) {
	a.discoveryMu.Lock()
	a.discoveryContext = ctx
	a.discoveryMu.Unlock()
	a.syncDiscovery()
}
func (a *App) syncDiscovery() {
	a.discoveryMu.Lock()
	defer a.discoveryMu.Unlock()
	a.mu.Lock()
	effective := a.config.DiscoveryEnabled && !a.config.StartWithoutDiscovery && !a.noDiscovery
	name := a.config.DeviceName
	ad := discovery.Advertisement{}
	if s := a.session; effective && s != nil && s.role == "host" && !s.relay && !s.connected && time.Now().Before(s.expires) {
		ad = discovery.Advertisement{Name: name, Address: s.address}
	}
	a.mu.Unlock()
	if !effective {
		if a.discovery != nil {
			a.discovery.Close()
			a.discovery = nil
		}
		return
	}
	if a.discoveryContext == nil {
		return
	}
	if a.discovery == nil {
		a.discovery = discovery.New(a.discoveryContext, randomHex(8))
	}
	a.discovery.SetAdvertisement(ad)
}
func (a *App) stopDiscovery() {
	a.discoveryMu.Lock()
	defer a.discoveryMu.Unlock()
	if a.discovery != nil {
		a.discovery.Close()
		a.discovery = nil
	}
	a.discoveryContext = nil
}
func (a *App) discoveredHosts(w http.ResponseWriter, r *http.Request) {
	if r.Method != "GET" {
		fail(w, 405, "GET required.")
		return
	}
	a.syncDiscovery()
	a.discoveryMu.Lock()
	defer a.discoveryMu.Unlock()
	a.mu.Lock()
	effective := a.config.DiscoveryEnabled && !a.config.StartWithoutDiscovery && !a.noDiscovery
	noDiscoveryFlag := a.noDiscovery
	startWithout := a.config.StartWithoutDiscovery
	a.mu.Unlock()
	hosts := []discovery.Host{}
	status := "Discovery is disabled"
	if noDiscoveryFlag {
		status = "Discovery disabled at startup (-no-discovery)"
	} else if startWithout {
		status = "Discovery disabled (restricted network mode)"
	}
	if a.discovery != nil {
		hosts, status = a.discovery.Snapshot()
	}
	jsonOut(w, 200, map[string]any{"enabled": effective, "hosts": hosts, "status": status})
}
