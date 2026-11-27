# UI review — PeerStream 0.4.1

Reviewed on 2026-10-03 using two actual Chromium 131 browser peers and synthetic camera, microphone and display capture. Before and after screenshots were captured during this review. Windows capability and input application were simulated in the development browser checks; the input messages themselves used the real WebRTC channel. Screenshots establish layout and visible state, not native Windows input behavior or full accessibility compliance.

## 1. Call controls — improved

The earlier call displayed unavailable native-control actions alongside ordinary call controls. Unsupported actions are now hidden until the desktop or peer can support them. The remaining controls fit desktop, narrow, landscape and short windows. Peer-tools updates preserve the existing video elements and keyboard focus.

Before:

![Call before review](ui-review-0.4.1/01-call-before.png)

After:

![Call after review](ui-review-0.4.1/01-call-after.png)

## 2. Clipboard — corrected

The inline panel compressed the landscape video and put copy actions below the visible area. The replacement dialog keeps actions visible, provides separate labelled send and received fields, and closes with its Close button or Escape. Tab stays inside the dialog; dismissal returns focus to the call's Clipboard button. An incoming message preserves the send field's draft and selection.

Delivery status now waits for a matching receipt. A busy receiver rejects a transfer explicitly; missing receipts produce an unconfirmed status. Incoming text remains literal and requires an explicit Copy action. Ending a call while the dialog is open clears its private draft and received content before another call.

Before, narrow and landscape:

![Clipboard before on a narrow window](ui-review-0.4.1/02-clipboard-before-narrow.png)

![Clipboard before in landscape](ui-review-0.4.1/02-clipboard-before-landscape.png)

After, narrow, landscape and short:

![Clipboard dialog on a narrow window](ui-review-0.4.1/02-clipboard-after-narrow.png)

![Clipboard dialog in landscape](ui-review-0.4.1/02-clipboard-after-landscape.png)

![Clipboard dialog in a short window](ui-review-0.4.1/02-clipboard-after-short.png)

## 3. Screen control — improved, target-device checks pending

The active screen has a visible border and instructions for releasing keyboard/mouse control with Escape. The sharer sees the active grant and can revoke it. A revoke action remains available when the sharer visits Doctor or Settings. Browser checks exercise Escape, sharing-stop revocation, key repeat, small trackpad deltas and grant visibility in Doctor. Backend tests cover canonical held-key/button identities and cleanup.

![Active control with simulated Windows input driver](ui-review-0.4.1/03-control-active.png)

Native Windows movement, clicks, dragging, keyboard layouts, scaling, elevated windows, tray behavior and revocation with another application focused still require a Windows machine. Physical media and real network interruptions also remain unverified.

## Verification

Go race tests, Linux and Windows vet, 36 frontend tests, real browser call checks, startup/settings/missing-device checks and all three release builds passed. Browser call evidence is in [webrtc-0.4.1.json](webrtc-0.4.1.json); release details and limits are in [validation.md](validation.md). The runnable release reports `PeerStream 0.4.1 (fa84725-dirty)` because the feature and review changes remain uncommitted on `codex/remote-control-clipboard`.
