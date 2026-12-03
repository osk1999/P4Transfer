// Key derivation, encrypted signaling, and the short authentication string (SAS).
// Everything here uses the browser's Web Crypto API. No custom primitives.

const enc = new TextEncoder();
const dec = new TextDecoder();

export const b64u = {
  enc(bytes: Uint8Array): string {
    let s = "";
    for (const b of bytes) s += String.fromCharCode(b);
    return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  },
  /** Returns a plain ArrayBuffer, which Web Crypto accepts as BufferSource. */
  dec(str: string): ArrayBuffer {
    const s = str.replace(/-/g, "+").replace(/_/g, "/");
    const bin = atob(s + "=".repeat((4 - (s.length % 4)) % 4));
    const buf = new ArrayBuffer(bin.length);
    const view = new Uint8Array(buf);
    for (let i = 0; i < bin.length; i++) view[i] = bin.charCodeAt(i);
    return buf;
  },
};

/** 128-bit secret, base64url, 22 characters. */
export const SECRET_RE = /^[A-Za-z0-9_-]{22}$/;

export function randomSecret(): string {
  return b64u.enc(crypto.getRandomValues(new Uint8Array(16)));
}

async function hkdf(secret: string, info: string, bits: number): Promise<ArrayBuffer> {
  const ikm = await crypto.subtle.importKey("raw", b64u.dec(secret), "HKDF", false, ["deriveBits"]);
  return crypto.subtle.deriveBits(
    { name: "HKDF", hash: "SHA-256", salt: new ArrayBuffer(0), info: enc.encode(info) },
    ikm,
    bits
  );
}

/** Public room name. The server sees this, but cannot reverse it into the secret. */
export async function deriveRoomId(secret: string): Promise<string> {
  return b64u.enc(new Uint8Array(await hkdf(secret, "p2p-room-v1", 128)));
}

/** Key that encrypts signaling messages. Never sent anywhere. */
export async function deriveSignalKey(secret: string): Promise<CryptoKey> {
  const raw = await hkdf(secret, "p2p-signal-v1", 256);
  return crypto.subtle.importKey("raw", raw, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}

/**
 * AES-GCM envelope for signaling. Each message carries the sender's role and a
 * strictly increasing sequence number, both bound as AAD, so the server cannot
 * reflect, replay, or reorder messages without detection.
 */
export class SignalCipher {
  private seq = 0;
  private lastSeen = -1;

  constructor(private key: CryptoKey, private role: "sender" | "receiver") {}

  async seal(payload: object): Promise<string> {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const seq = this.seq++;
    const ct = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: enc.encode(`${this.role}:${seq}`) },
      this.key,
      enc.encode(JSON.stringify(payload))
    );
    return JSON.stringify({ role: this.role, seq, iv: b64u.enc(iv), ct: b64u.enc(new Uint8Array(ct)) });
  }

  async open(envelope: string): Promise<Record<string, any>> {
    const e = JSON.parse(envelope);
    if (e.role === this.role) throw new Error("Reflected message");
    if (!Number.isInteger(e.seq) || e.seq <= this.lastSeen) throw new Error("Replayed or reordered message");
    this.lastSeen = e.seq; // advance before awaiting so concurrent opens can't race
    const pt = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: b64u.dec(e.iv), additionalData: enc.encode(`${e.role}:${e.seq}`) },
      this.key,
      b64u.dec(e.ct)
    );
    return JSON.parse(dec.decode(pt));
  }
}

/** Extracts the DTLS certificate fingerprint from an SDP string. */
export function extractFingerprint(sdp: string): string {
  const m = /a=fingerprint:sha-256 ([0-9A-Fa-f:]+)/.exec(sdp);
  if (!m) throw new Error("No DTLS fingerprint in SDP");
  return m[1].toUpperCase();
}

/**
 * Short authentication string. Both sides sort the two fingerprints, so they
 * compute the same value. A man in the middle would make the two screens differ.
 */
export async function computeSas(fpLocal: string, fpRemote: string, roomId: string): Promise<string> {
  const [a, b] = [fpLocal, fpRemote].sort();
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(`SAS|${a}|${b}|${roomId}`)));
  const n = ((digest[0] << 24) | (digest[1] << 16) | (digest[2] << 8) | digest[3]) >>> 0;
  const code = String(n % 1_000_000).padStart(6, "0");
  return `${code.slice(0, 3)} ${code.slice(3)}`;
}