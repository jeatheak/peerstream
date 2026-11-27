// Package discovery browses and advertises only _peerstream._tcp.local. using
// IPv4 mDNS/DNS-SD. Discovery never carries pairing codes or media.
package discovery

import (
	"context"
	"encoding/binary"
	"net"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

var group = &net.UDPAddr{IP: net.IPv4(224, 0, 0, 251), Port: 5353}

const recordTTL = 30

type Host struct {
	ID      string `json:"id"`
	Name    string `json:"name"`
	Address string `json:"address"`
}
type Advertisement struct{ Name, Address string }
type cached struct {
	record
	expires time.Time
}
type Service struct {
	mu                 sync.Mutex
	conns              []*net.UDPConn
	instance, hostname string
	advertisement      Advertisement
	cache              map[string]cached
	lastResponse       time.Time
	stopped            bool
	status             string
	cancel             context.CancelFunc
	workers            sync.WaitGroup
}

func ipString(b []byte) string { return net.IP(b).String() }
func privateIPv4(ip net.IP) bool {
	return ip.To4() != nil && (ip.IsPrivate() || ip.IsLinkLocalUnicast()) && !ip.IsLoopback()
}
func New(ctx context.Context, id string) *Service {
	ctx, cancel := context.WithCancel(ctx)
	s := &Service{instance: "peerstream-" + id + "." + serviceName, hostname: "peerstream-" + id + ".local.", cache: map[string]cached{}, cancel: cancel}
	interfaces, _ := net.Interfaces()
	for _, iface := range interfaces {
		if iface.Flags&net.FlagUp == 0 || iface.Flags&net.FlagMulticast == 0 || iface.Flags&net.FlagLoopback != 0 {
			continue
		}
		addresses, _ := iface.Addrs()
		usable := false
		for _, addr := range addresses {
			ip, _, err := net.ParseCIDR(addr.String())
			if err == nil && privateIPv4(ip) {
				usable = true
			}
		}
		if !usable {
			continue
		}
		conn, err := net.ListenMulticastUDP("udp4", &iface, group)
		if err != nil {
			continue
		}
		if configureSocket(conn) != nil {
			_ = conn.Close()
			continue
		}
		_ = conn.SetReadBuffer(64 << 10)
		s.conns = append(s.conns, conn)
	}
	s.status = "Searching for PeerStream hosts"
	if len(s.conns) == 0 {
		s.status = "Discovery unavailable: no usable multicast socket. Check LAN interfaces, UDP 5353 and local mDNS service policy."
	}
	for _, conn := range s.conns {
		s.workers.Add(1)
		go s.receive(conn)
	}
	s.workers.Add(1)
	go func() {
		defer s.workers.Done()
		tick := time.NewTicker(15 * time.Second)
		defer tick.Stop()
		s.Browse()
		for {
			select {
			case <-ctx.Done():
				return
			case <-tick.C:
				s.Browse()
				s.announce(recordTTL)
			}
		}
	}()
	return s
}
func (s *Service) send(b []byte, dest *net.UDPAddr) {
	if len(b) == 0 {
		return
	}
	// Calls hold the service mutex; closing/reconfiguration cannot race writes.
	for _, conn := range s.conns {
		_ = conn.SetWriteDeadline(time.Now().Add(200 * time.Millisecond))
		_, _ = conn.WriteToUDP(b, dest)
	}
}
func (s *Service) Browse() {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.stopped {
		return
	}
	s.send(query([]question{{serviceName, typePTR, 1}}), group)
}
func (s *Service) SetAdvertisement(ad Advertisement) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.stopped || ad == s.advertisement {
		return
	}
	if s.advertisement.Address != "" {
		s.send(s.response(0, nil), group)
	}
	s.advertisement = ad
	if ad.Address != "" {
		s.send(s.response(recordTTL, nil), group)
	}
}
func (s *Service) response(ttl uint32, legacy *packet) []byte {
	host, portText, err := net.SplitHostPort(s.advertisement.Address)
	ip := net.ParseIP(host).To4()
	port, _ := strconv.Atoi(portText)
	if err != nil || !privateIPv4(ip) || port <= 0 || port > 65535 {
		return nil
	}
	b := make([]byte, 12)
	unique := true
	if legacy != nil {
		b = query(legacy.questions)
		binary.BigEndian.PutUint16(b, legacy.id)
		unique = false
		if ttl > 10 {
			ttl = 10
		}
	}
	binary.BigEndian.PutUint16(b[2:], 0x8400)
	binary.BigEndian.PutUint16(b[6:], 4)
	b = appendRecord(b, serviceName, typePTR, ttl, nameBytes(s.instance), false)
	srv := make([]byte, 4)
	srv = u16(srv, uint16(port))
	srv = append(srv, nameBytes(s.hostname)...)
	b = appendRecord(b, s.instance, typeSRV, ttl, srv, unique)
	txt := []byte{}
	for _, value := range []string{"version=1", "name=" + s.advertisement.Name} {
		if len(value) > 255 {
			return nil
		}
		txt = append(txt, byte(len(value)))
		txt = append(txt, value...)
	}
	b = appendRecord(b, s.instance, typeTXT, ttl, txt, unique)
	return appendRecord(b, s.hostname, typeA, ttl, ip, unique)
}
func (s *Service) announce(ttl uint32) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if !s.stopped && s.advertisement.Address != "" {
		s.send(s.response(ttl, nil), group)
	}
}
func (s *Service) receive(conn *net.UDPConn) {
	defer s.workers.Done()
	b := make([]byte, 9001)
	for {
		n, source, err := conn.ReadFromUDP(b)
		if err != nil {
			return
		}
		if !privateIPv4(source.IP) {
			continue
		}
		p, err := parse(b[:n])
		if err != nil {
			continue
		}
		s.mu.Lock()
		if s.stopped {
			s.mu.Unlock()
			return
		}
		if p.flags&0x8000 != 0 {
			s.observe(p, time.Now())
		} else if s.advertisement.Address != "" && time.Since(s.lastResponse) >= time.Second {
			match, unicast := false, source.Port != 5353
			for _, q := range p.questions {
				if q.class&0x7fff != 1 {
					continue
				}
				if (q.name == serviceName && (q.kind == typePTR || q.kind == typeANY)) || (q.name == s.instance && (q.kind == typeSRV || q.kind == typeTXT || q.kind == typeANY)) || (q.name == s.hostname && (q.kind == typeA || q.kind == typeANY)) {
					match = true
					unicast = unicast || q.class&0x8000 != 0
				}
			}
			for _, r := range p.records {
				if r.name == serviceName && r.kind == typePTR && r.target == s.instance && r.ttl >= recordTTL/2 {
					match = false
				}
			}
			if match {
				dest := group
				var legacy *packet
				if unicast {
					dest = source
					if source.Port != 5353 {
						legacy = &p
					}
				}
				s.send(s.response(recordTTL, legacy), dest)
				s.lastResponse = time.Now()
			}
		}
		s.mu.Unlock()
	}
}
func cacheKey(r record) string {
	key := r.name + "/" + strconv.Itoa(int(r.kind))
	if r.kind == typePTR {
		key += "/" + r.target
	}
	return key
}
func (s *Service) observe(p packet, now time.Time) {
	// Restrict caching to our service and its referenced IPv4 hostnames.
	targets := map[string]bool{}
	for key, c := range s.cache {
		if !now.Before(c.expires) {
			delete(s.cache, key)
		} else if c.kind == typeSRV {
			targets[c.target] = true
		}
	}
	for _, r := range p.records {
		if r.kind == typeSRV && strings.HasSuffix(r.name, "."+serviceName) {
			targets[r.target] = true
		}
	}
	for _, r := range p.records {
		relevant := (r.name == serviceName && r.kind == typePTR && strings.HasSuffix(r.target, "."+serviceName)) || (strings.HasSuffix(r.name, "."+serviceName) && (r.kind == typeSRV || r.kind == typeTXT)) || (r.kind == typeA && targets[r.name] && privateIPv4(net.ParseIP(r.ip)))
		if !relevant {
			continue
		}
		key := cacheKey(r)
		if r.ttl == 0 {
			delete(s.cache, key)
			continue
		}
		if len(s.cache) >= 512 {
			if _, exists := s.cache[key]; !exists {
				continue
			}
		}
		ttl := r.ttl
		if ttl > recordTTL {
			ttl = recordTTL
		}
		s.cache[key] = cached{r, now.Add(time.Duration(ttl) * time.Second)}
	}
}
func (s *Service) Snapshot() ([]Host, string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	hosts := []Host{}
	now := time.Now()
	addresses := map[string]bool{}
	for _, c := range s.cache {
		if c.kind != typePTR || c.name != serviceName || c.target == s.instance || !now.Before(c.expires) {
			continue
		}
		srv := s.cache[c.target+"/33"]
		txt := s.cache[c.target+"/16"]
		a := s.cache[srv.target+"/1"]
		if !now.Before(srv.expires) || !now.Before(txt.expires) || !now.Before(a.expires) || srv.port == 0 || txt.text["version"] != "1" || !privateIPv4(net.ParseIP(a.ip)) {
			continue
		}
		name := txt.text["name"]
		if len(name) == 0 || len(name) > 60 {
			continue
		}
		address := net.JoinHostPort(a.ip, strconv.Itoa(int(srv.port)))
		if addresses[address] {
			continue
		}
		addresses[address] = true
		hosts = append(hosts, Host{c.target, name, address})
		if len(hosts) >= 64 {
			break
		}
	}
	sort.Slice(hosts, func(i, j int) bool {
		if hosts[i].Name == hosts[j].Name {
			return hosts[i].Address < hosts[j].Address
		}
		return hosts[i].Name < hosts[j].Name
	})
	status := s.status
	if len(s.conns) > 0 && s.advertisement.Address != "" {
		status = "Discovery is active; this waiting PeerStream host is advertised"
	}
	return hosts, status
}
func (s *Service) Close() {
	s.mu.Lock()
	if s.stopped {
		s.mu.Unlock()
		return
	}
	if s.advertisement.Address != "" {
		s.send(s.response(0, nil), group)
	}
	s.stopped = true
	s.cancel()
	for _, conn := range s.conns {
		_ = conn.Close()
	}
	s.cache = map[string]cached{}
	s.mu.Unlock()
	s.workers.Wait()
}
