// Capture errors describe observations; browser/OS policy is never bypassed.
export function captureFailure(error, label = "Camera or microphone") {
  const code = error?.name || "UnknownError";
  const explanations = {
    NotAllowedError:
      "Access was denied without necessarily showing a prompt. Open the site controls beside the browser address, allow Camera and Microphone, then retry. On Windows, also check Settings → Privacy & security → Camera/Microphone and allow desktop apps. Managed browser policies may require your administrator.",
    PermissionDeniedError:
      "Access was denied. Allow Camera and Microphone in this site's browser settings and in Windows privacy settings, then retry.",
    NotFoundError:
      "No matching device is available to the browser. Check the device connection and Windows Camera or Sound settings. Browser or Windows restrictions can also hide devices; a permission prompt may not appear. In an RDP session, check camera/microphone redirection or test on your local computer.",
    DevicesNotFoundError:
      "No matching device is available to the browser. Check its connection and Windows Camera or Sound settings, then retry.",
    NotReadableError:
      "The browser could not open the device. Close other apps using it (such as Camera, Teams or Zoom), check Windows privacy settings and the driver, then retry.",
    TrackStartError:
      "The browser could not start the device. Close other camera/audio apps and check the device driver, then retry.",
    OverconstrainedError:
      "The selected device or capture settings are unavailable. Choose Automatic for camera and microphone in PeerStream Settings, then retry.",
    SecurityError:
      "Media capture is disabled in this browser context. Open PeerStream in a normal browser tab at its local address and check browser or organization policy.",
    TypeError:
      "Media capture is unavailable in this context. Open PeerStream using its executable and local browser address (127.0.0.1), rather than a remote page or embedded preview.",
    AbortError:
      "The capture request was interrupted. Retry and check device availability if it fails again.",
    InvalidStateError:
      "This browser tab is not active. Bring the PeerStream tab to the foreground and retry.",
  };
  return {
    code,
    message: `${label}: ${explanations[code] || "Capture failed. Check browser site permissions, Windows privacy settings and device availability, then retry."}`,
  };
}

// Separate requests allow a working device to be tested when the other is missing.
// Every acquired track is stopped, including results from a cancelled operation.
export async function testCaptureDevices(capture, current = () => true) {
  const results = {};
  for (const [kind, label] of [
    ["camera", "Camera"],
    ["microphone", "Microphone"],
  ]) {
    if (!current()) return null;
    try {
      const stream = await capture({
        video: kind === "camera",
        audio: kind === "microphone",
      });
      try {
        const tracks =
          kind === "camera" ? stream.getVideoTracks() : stream.getAudioTracks();
        results[kind] = tracks.some((t) => t.readyState === "live")
          ? { available: true, code: "", message: `${label}: access succeeded` }
          : {
              available: false,
              ...captureFailure({ name: "NotReadableError" }, label),
            };
      } finally {
        stream.getTracks().forEach((t) => t.stop());
      }
    } catch (error) {
      results[kind] = { available: false, ...captureFailure(error, label) };
    }
    if (!current()) return null;
  }
  return results;
}

export async function mediaPermissions(permissions) {
  const values = {};
  for (const kind of ["camera", "microphone"]) {
    try {
      const result = await permissions.query({ name: kind });
      values[kind] = ["granted", "denied", "prompt"].includes(result.state)
        ? result.state
        : "Unavailable";
    } catch {
      values[kind] = "Unavailable";
    }
  }
  return values;
}
