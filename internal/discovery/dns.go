package discovery

// A small, bounded DNS-SD codec for PeerStream discovery. It does not resolve
// arbitrary names or implement a general DNS server.
import (
	"encoding/binary"
	"errors"
	"strings"
)

const serviceName = "_peerstream._tcp.local."
const (
	typeA   = 1
	typePTR = 12
	typeTXT = 16
	typeSRV = 33
	typeANY = 255
)

var malformed = errors.New("invalid discovery DNS packet")

type question struct {
	name        string
	kind, class uint16
}
type record struct {
	name       string
	kind       uint16
	ttl        uint32
	target, ip string
	port       uint16
	text       map[string]string
}
type packet struct {
	id, flags uint16
	questions []question
	records   []record
}

func readName(b []byte, pos int) (string, int, error) {
	labels := []string{}
	next := -1
	length := 0
	for hops := 0; hops < 64; hops++ {
		if pos >= len(b) {
			return "", 0, malformed
		}
		n := int(b[pos])
		pos++
		if n == 0 {
			if next < 0 {
				next = pos
			}
			return strings.ToLower(strings.Join(labels, ".")) + ".", next, nil
		}
		if n&0xc0 == 0xc0 {
			if pos >= len(b) {
				return "", 0, malformed
			}
			if next < 0 {
				next = pos + 1
			}
			pos = (n&0x3f)<<8 | int(b[pos])
			continue
		}
		if n > 63 || pos+n > len(b) {
			return "", 0, malformed
		}
		length += n + 1
		if length > 254 {
			return "", 0, malformed
		}
		labels = append(labels, string(b[pos:pos+n]))
		pos += n
	}
	return "", 0, malformed
}
func parse(b []byte) (packet, error) {
	var p packet
	if len(b) < 12 || len(b) > 9000 {
		return p, malformed
	}
	p.id = binary.BigEndian.Uint16(b)
	p.flags = binary.BigEndian.Uint16(b[2:])
	if p.flags&0x780f != 0 {
		return p, malformed
	}
	questions := int(binary.BigEndian.Uint16(b[4:]))
	records := int(binary.BigEndian.Uint16(b[6:])) + int(binary.BigEndian.Uint16(b[8:])) + int(binary.BigEndian.Uint16(b[10:]))
	if questions > 32 || records > 128 {
		return p, malformed
	}
	pos := 12
	for i := 0; i < questions; i++ {
		name, end, err := readName(b, pos)
		if err != nil || end+4 > len(b) {
			return p, malformed
		}
		p.questions = append(p.questions, question{name, binary.BigEndian.Uint16(b[end:]), binary.BigEndian.Uint16(b[end+2:])})
		pos = end + 4
	}
	for i := 0; i < records; i++ {
		name, end, err := readName(b, pos)
		if err != nil || end+10 > len(b) {
			return p, malformed
		}
		r := record{name: name, kind: binary.BigEndian.Uint16(b[end:]), ttl: binary.BigEndian.Uint32(b[end+4:])}
		class := binary.BigEndian.Uint16(b[end+2:]) & 0x7fff
		start := end + 10
		pos = start + int(binary.BigEndian.Uint16(b[end+8:]))
		if pos > len(b) {
			return p, malformed
		}
		if class != 1 {
			continue
		}
		switch r.kind {
		case typePTR:
			target, next, e := readName(b, start)
			if e != nil || next > pos {
				return p, malformed
			}
			r.target = target
		case typeSRV:
			if start+6 > pos {
				return p, malformed
			}
			r.port = binary.BigEndian.Uint16(b[start+4:])
			target, next, e := readName(b, start+6)
			if e != nil || next > pos {
				return p, malformed
			}
			r.target = target
		case typeTXT:
			r.text = map[string]string{}
			for at := start; at < pos; {
				n := int(b[at])
				at++
				if at+n > pos {
					return p, malformed
				}
				key, value, _ := strings.Cut(string(b[at:at+n]), "=")
				r.text[strings.ToLower(key)] = value
				at += n
			}
		case typeA:
			if pos-start != 4 {
				return p, malformed
			}
			r.ip = ipString(b[start:pos])
		default:
			continue
		}
		p.records = append(p.records, r)
	}
	return p, nil
}
func nameBytes(name string) []byte {
	var b []byte
	for _, label := range strings.Split(strings.TrimSuffix(name, "."), ".") {
		b = append(b, byte(len(label)))
		b = append(b, label...)
	}
	return append(b, 0)
}
func u16(b []byte, v uint16) []byte { return binary.BigEndian.AppendUint16(b, v) }
func query(questions []question) []byte {
	b := make([]byte, 12)
	binary.BigEndian.PutUint16(b[4:], uint16(len(questions)))
	for _, q := range questions {
		b = append(b, nameBytes(q.name)...)
		b = u16(b, q.kind)
		b = u16(b, q.class)
	}
	return b
}
func appendRecord(b []byte, name string, kind uint16, ttl uint32, data []byte, unique bool) []byte {
	b = append(b, nameBytes(name)...)
	b = u16(b, kind)
	class := uint16(1)
	if unique {
		class |= 0x8000
	}
	b = u16(b, class)
	b = binary.BigEndian.AppendUint32(b, ttl)
	b = u16(b, uint16(len(data)))
	return append(b, data...)
}
