package protocol

import (
	"bytes"
	"testing"
)

func TestPollPagesResumeFromLastDeliveredID(t *testing.T) {
	events := make([]Event, 2+PollBatchSize+1)
	for i := range events {
		events[i].ID = uint64(i + 21) // The oldest entries have already expired.
	}
	events[0].Payload = bytes.Repeat([]byte("x"), 40000)
	events[1].Payload = events[0].Payload

	var since uint64
	for _, size := range []int{1, PollBatchSize, 2} {
		page := PendingEvents(events, since)
		if len(page) != size {
			t.Fatalf("after %d: got %d events, want %d", since, len(page), size)
		}
		if since != 0 && page[0].ID != since+1 {
			t.Fatal("lost or repeated an event at a page boundary")
		}
		since = page[len(page)-1].ID
	}
	if len(PendingEvents(events, since)) != 0 {
		t.Fatal("poll at the end of the queue repeated an event")
	}
}
