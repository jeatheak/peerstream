package discovery

import (
	"context"
	"encoding/binary"
	"fmt"
	"net"
	"strings"
	"testing"
	"time"
)

func fixture() *Service {
	return &Service{instance: "peerstream-test." + serviceName, hostname: "peerstream-test.local.", advertisement: Advertisement{"Host laptop", "192.168.7.9:47393"}, cache: map[string]cached{}}
}
func TestDNSServiceRecordsAndGoodbye(t *testing.T) {
	host := fixture()
	bytes := host.response(recordTTL, nil)
	p, err := parse(bytes)
	if err != nil {
		t.Fatal(err)
	}
	if len(p.records) != 4 || p.records[0].name != serviceName || p.records[1].port != 47393 || p.records[2].text["name"] != "Host laptop" {
		t.Fatal(p)
	}
	client := fixture()
	client.instance = "peerstream-client." + serviceName
	client.observe(p, time.Now())
	peers, _ := client.Snapshot()
	if len(peers) != 1 || peers[0].Address != "192.168.7.9:47393" {
		t.Fatal(peers)
	}
	if strings.Contains(string(bytes), "code=") || strings.Contains(string(bytes), "token=") {
		t.Fatal("advertisement includes secrets")
	}
	goodbye, _ := parse(host.response(0, nil))
	client.observe(goodbye, time.Now())
	peers, _ = client.Snapshot()
	if len(peers) != 0 {
		t.Fatal("goodbye did not remove host")
	}
	client.observe(p, time.Now().Add(-time.Minute))
	peers, _ = client.Snapshot()
	if len(peers) != 0 {
		t.Fatal("expired host retained")
	}
}
func TestServiceFilteringAndBoundedCache(t *testing.T) {
	s := fixture()
	s.observe(packet{records: []record{{name: "_other._tcp.local.", kind: typePTR, target: "Other._other._tcp.local.", ttl: 120}, {name: "example.local.", kind: typeA, ip: "8.8.8.8", ttl: 120}}}, time.Now())
	if len(s.cache) != 0 {
		t.Fatal("cached an unrelated service")
	}
	p, _ := parse(s.response(recordTTL, nil))
	s.observe(p, time.Now())
	peers, _ := s.Snapshot()
	if len(peers) != 0 {
		t.Fatal("self discovery retained")
	}
	p.records[2].text["version"] = "2"
	s.instance = "another." + serviceName
	s.observe(p, time.Now())
	peers, _ = s.Snapshot()
	if len(peers) != 0 {
		t.Fatal("incompatible protocol offered")
	}
	for i := 0; i < 1000; i++ {
		s.observe(packet{records: []record{{name: fmt.Sprintf("host-%d.%s", i, serviceName), kind: typeSRV, target: "example.local.", port: 123, ttl: 120}}}, time.Now())
	}
	if len(s.cache) > 512 {
		t.Fatal("discovery cache grew past its bound")
	}

}
func TestCompressedDNSNamesAndInvalidPackets(t *testing.T) {
	b := query([]question{{serviceName, typePTR, 1}})
	b = append(b, 0xc0, 12)
	b = u16(b, typePTR)
	b = u16(b, 1)
	binary.BigEndian.PutUint16(b[4:], 2)
	p, err := parse(b)
	if err != nil || len(p.questions) != 2 || p.questions[1].name != serviceName {
		t.Fatal(p, err)
	}
	loop := make([]byte, 18)
	binary.BigEndian.PutUint16(loop[4:], 1)
	loop[12], loop[13] = 0xc0, 12
	if _, err := parse(loop); err == nil {
		t.Fatal("compression cycle accepted")
	}
	valid := fixture().response(recordTTL, nil)
	for n := 0; n < len(valid); n++ {
		if _, err := parse(valid[:n]); err == nil {
			t.Fatalf("accepted truncated response at %d", n)
		}
	}
}
func TestLegacyUnicastReplyRepeatsQuestionAndID(t *testing.T) {
	req := packet{id: 123, questions: []question{{serviceName, typePTR, 1}}}
	bytes := fixture().response(recordTTL, &req)
	p, err := parse(bytes)
	if err != nil || p.id != 123 || len(p.questions) != 1 {
		t.Fatal(p, err)
	}
	for _, r := range p.records {
		if r.ttl > 10 {
			t.Fatal("legacy TTL too long")
		}
	}
}
func TestRealMulticastDiscoveryLifecycle(t *testing.T) {
	if testing.Short() {
		t.Skip("multicast integration")
	}
	host := New(context.Background(), "integration-host")
	defer host.Close()
	client := New(context.Background(), "integration-client")
	defer client.Close()
	if len(host.conns) == 0 || len(client.conns) == 0 {
		t.Skip("no multicast-capable LAN interface")
	}
	var ip string
	interfaces, _ := net.Interfaces()
	for _, iface := range interfaces {
		if iface.Flags&net.FlagMulticast == 0 {
			continue
		}
		addresses, _ := iface.Addrs()
		for _, addr := range addresses {
			candidate, _, _ := net.ParseCIDR(addr.String())
			if privateIPv4(candidate) {
				ip = candidate.String()
				break
			}
		}
		if ip != "" {
			break
		}
	}
	host.SetAdvertisement(Advertisement{"Discovery integration", net.JoinHostPort(ip, "47393")})
	client.Browse()
	deadline := time.Now().Add(3 * time.Second)
	for {
		hosts, _ := client.Snapshot()
		found := false
		for _, h := range hosts {
			if h.Name == "Discovery integration" {
				found = true
			}
		}
		if found {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("real multicast host was not discovered")
		}
		time.Sleep(20 * time.Millisecond)
	}
	host.SetAdvertisement(Advertisement{})
	deadline = time.Now().Add(time.Second)
	for {
		hosts, _ := client.Snapshot()
		found := false
		for _, h := range hosts {
			if h.Name == "Discovery integration" {
				found = true
			}
		}
		if !found {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("real multicast goodbye was not observed")
		}
		time.Sleep(20 * time.Millisecond)
	}
}
func FuzzDNSPacket(f *testing.F) {
	f.Add(fixture().response(recordTTL, nil))
	f.Add(query([]question{{serviceName, typePTR, 1}}))
	f.Add([]byte{0xc0, 0})
	f.Fuzz(func(t *testing.T, b []byte) { _, _ = parse(b) })
}
