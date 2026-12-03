// WebRTC configuration and path detection. ICE, DTLS and SCTP run inside the browser.

export type PathType = "direct" | "relayed" | "unknown";

export function buildRtcConfig(): RTCConfiguration {
  const stun = "stun:stun.l.google.com:19302"
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  const iceServers: RTCIceServer[] = [{ urls: stun }];

  return {
    iceServers,
    iceTransportPolicy: "all",
    bundlePolicy: "max-bundle",
  };
}

/** Reads the selected candidate pair from getStats() to report direct or relayed. */
export async function detectPath(pc: RTCPeerConnection): Promise<PathType> {
  const stats = await pc.getStats();
  let pair: any;
  stats.forEach((r: any) => {
    if (r.type === "transport" && r.selectedCandidatePairId) pair = stats.get(r.selectedCandidatePairId);
  });
  if (!pair) {
    stats.forEach((r: any) => {
      if (r.type === "candidate-pair" && r.nominated && r.state === "succeeded") pair = r;
    });
  }
  if (!pair) return "unknown";
  const local: any = stats.get(pair.localCandidateId);
  const remote: any = stats.get(pair.remoteCandidateId);
  return local?.candidateType === "relay" || remote?.candidateType === "relay" ? "relayed" : "direct";
}
