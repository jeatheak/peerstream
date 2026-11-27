// Package protocol defines the versioned, session-scoped signaling contract.
package protocol

import (
	"encoding/json"
	"sort"
)

const Version = 1

const PollBatchSize = 32

type Signal struct {
	Version   int             `json:"version"`
	SessionID string          `json:"sessionId"`
	Type      string          `json:"type"`
	From      string          `json:"from,omitempty"`
	To        string          `json:"to,omitempty"`
	Payload   json.RawMessage `json:"payload,omitempty"`
}

type Event struct {
	ID        uint64          `json:"id"`
	Version   int             `json:"version"`
	SessionID string          `json:"sessionId"`
	Type      string          `json:"type"`
	From      string          `json:"from,omitempty"`
	To        string          `json:"to,omitempty"`
	Payload   json.RawMessage `json:"payload,omitempty"`
}

// PendingEvents returns a page of immutable queue entries after the client's cursor.
func PendingEvents(events []Event, since uint64) []Event {
	start := sort.Search(len(events), func(i int) bool { return events[i].ID > since })
	end := start
	size := 0
	for end < len(events) && end-start < PollBatchSize {
		// Leave space for IDs, routing fields and JSON delimiters.
		size += len(events[end].Payload) + 256
		if end > start && size > 64<<10 {
			break
		}
		end++
	}
	return events[start:end]
}

func ValidType(t string) bool {
	switch t {
	case "offer", "answer", "candidate", "hangup", "restart":
		return true
	}
	return false
}
func (s Signal) ValidFor(sessionID string) bool {
	return s.Version == Version && sessionID != "" && s.SessionID == sessionID && ValidType(s.Type) && len(s.Payload) <= 65536
}
