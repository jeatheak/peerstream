package control

import (
	"errors"
	"math"
	"sync"
	"testing"
	"time"
)

type recorder struct {
	mu     sync.Mutex
	events []Event
	fail   bool
}

func (r *recorder) Apply(e Event) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.fail {
		return errors.New("blocked")
	}
	r.events = append(r.events, e)
	return nil
}
func TestGrantReleasesInputAndRejectsStaleTokens(t *testing.T) {
	d := &recorder{}
	g := New(d, "permission")
	defer g.Revoke()
	for _, e := range []Event{{Kind: "key", Code: "ControlLeft", Down: true}, {Kind: "button", Button: 0, X: .5, Y: .5, Down: true}} {
		if err := g.Input("permission", e); err != nil {
			t.Fatal(err)
		}
	}
	if g.RevokeToken("old") {
		t.Fatal("stale revoke succeeded")
	}
	if err := g.Input("old", Event{Kind: "key", Code: "KeyA", Down: true}); err == nil {
		t.Fatal("stale token accepted")
	}
	if !g.Renew("permission") {
		t.Fatal("valid permission lost")
	}
	g.Revoke()
	if len(d.events) != 4 || d.events[2].Down || d.events[3].Down {
		t.Fatalf("held inputs not released: %+v", d.events)
	}
	if g.Renew("permission") || g.Input("permission", Event{Kind: "move"}) == nil {
		t.Fatal("revoked permission accepted")
	}
}
func TestExpiredLeaseCannotBeRenewedOrKeepKeysHeld(t *testing.T) {
	d := &recorder{}
	g := New(d, "permission")
	defer g.Revoke()
	_ = g.Input("permission", Event{Kind: "key", Code: "ShiftLeft", Down: true})
	g.mu.Lock()
	g.deadline = time.Now().Add(-time.Second)
	g.mu.Unlock()
	if g.Renew("permission") {
		t.Fatal("expired lease renewed")
	}
	g.expire()
	if len(d.events) != 2 || d.events[1].Down {
		t.Fatalf("expiry did not release key: %+v", d.events)
	}
}
func TestReleaseRetainsGrantAndRateLimitRevokes(t *testing.T) {
	d := &recorder{}
	g := New(d, "permission")
	defer g.Revoke()
	_ = g.Input("permission", Event{Kind: "key", Code: "KeyA", Down: true})
	_ = g.Input("permission", Event{Kind: "release"})
	if len(d.events) != 2 || d.events[1].Down || !g.Renew("permission") {
		t.Fatal("release must clear held keys without revoking")
	}
	for i := 0; i < 151; i++ {
		_ = g.Input("permission", Event{Kind: "move", X: .5, Y: .5})
	}
	if g.Renew("permission") {
		t.Fatal("rate limit did not revoke")
	}
}
func TestInputValidationAndDriverFailure(t *testing.T) {
	for _, e := range []Event{{Kind: "move", X: math.NaN()}, {Kind: "move", Y: math.Inf(1)}, {Kind: "move", X: 2}, {Kind: "button", Button: 3}, {Kind: "key", Code: "MetaLeft"}, {Kind: "wheel", Delta: 1201}, {Kind: "text"}} {
		if Valid(e) {
			t.Fatalf("invalid input accepted: %+v", e)
		}
	}
	for _, e := range []Event{{Kind: "move", X: 1, Y: 1}, {Kind: "button", Button: 2}, {Kind: "key", Code: "KeyA"}, {Kind: "key", Code: "ArrowUp"}, {Kind: "wheel", Delta: -120}, {Kind: "release"}} {
		if !Valid(e) {
			t.Fatalf("valid input rejected: %+v", e)
		}
	}
	d := &recorder{fail: true}
	g := New(d, "permission")
	defer g.Revoke()
	if g.Input("permission", Event{Kind: "move"}) == nil || g.Renew("permission") {
		t.Fatal("driver failure must revoke")
	}
}
func TestConcurrentLeaseAndRevocation(t *testing.T) {
	g := New(&recorder{}, "permission")
	defer g.Revoke()
	var wg sync.WaitGroup
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for j := 0; j < 20; j++ {
				g.Renew("permission")
				_ = g.Input("permission", Event{Kind: "move"})
				g.Revoke()
			}
		}()
	}
	wg.Wait()
	if g.Renew("permission") {
		t.Fatal("revocation lost to renewal")
	}
}

func TestMissingControllerHeartbeatReleasesHeldInput(t *testing.T) {
	d := &recorder{}
	g := New(d, "permission")
	defer g.Revoke()
	_ = g.Input("permission", Event{Kind: "button", Down: true})
	g.mu.Lock()
	g.lastInput = time.Now().Add(-3 * time.Second)
	g.mu.Unlock()
	g.releaseIdle()
	if len(d.events) != 2 || d.events[1].Down || !g.Renew("permission") {
		t.Fatal("idle controller must release held input while keeping explicit permission")
	}
	_ = g.Input("permission", Event{Kind: "keepalive"})
	if len(d.events) != 2 {
		t.Fatal("controller heartbeat reached native driver")
	}
}

func TestHeldInputIdentityIgnoresUnrelatedPayloadFields(t *testing.T) {
	g := New(&recorder{}, "permission")
	defer g.Revoke()
	for i := 0; i < 40; i++ {
		if err := g.Input("permission", Event{Kind: "key", Code: "KeyA", Down: true, Delta: i, Button: i}); err != nil {
			t.Fatal(err)
		}
		if err := g.Input("permission", Event{Kind: "button", Button: 0, Down: true, Code: "extra", Delta: i, X: .5, Y: .5}); err != nil {
			t.Fatal(err)
		}
	}
	g.mu.Lock()
	count := len(g.held)
	g.mu.Unlock()
	if count != 2 {
		t.Fatalf("held input grew with irrelevant fields: %d", count)
	}
	_ = g.Input("permission", Event{Kind: "key", Code: "KeyA"})
	_ = g.Input("permission", Event{Kind: "button", Button: 0})
	g.mu.Lock()
	count = len(g.held)
	g.mu.Unlock()
	if count != 0 {
		t.Fatal("ordinary ups failed to release canonical held identities")
	}
}
