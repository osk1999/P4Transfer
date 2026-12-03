// Binary framing for the file transfer, carried over the WebRTC data channel.
// Byte 0 is the frame type. CHUNK frames are binary; everything else is JSON.

export const CHUNK_SIZE = 16 * 1024; // 16 KiB: safe across browsers

export const FT = {
  META: 1,      // sender -> receiver: file details (JSON)
  ACCEPT: 2,    // receiver -> sender: user accepted, start streaming
  REJECT: 3,    // receiver -> sender: user declined
  CHUNK: 4,     // sender -> receiver: [type][u32 index][data]
  DONE: 5,      // sender -> receiver: final SHA-256 (JSON)
  CANCEL: 6,    // either way: abort
  VERIFIED: 7,  // either way: SAS confirmed locally
  ACK: 8,       // receiver -> sender: flow control, chunks written so far
  RESULT: 9,    // receiver -> sender: final ok / failure
} as const;

export interface Meta {
  name: string;
  size: number;
  mime: string;
  chunkSize: number;
  totalChunks: number;
}

export type Frame =
  | { kind: "chunk"; index: number; data: Uint8Array }
  | { kind: "control"; type: number; body: Record<string, any> };

const enc = new TextEncoder();
const dec = new TextDecoder();

export function control(type: number, body: object = {}): ArrayBuffer {
  const json = enc.encode(JSON.stringify(body));
  const out = new Uint8Array(1 + json.byteLength);
  out[0] = type;
  out.set(json, 1);
  return out.buffer;
}

export function chunk(index: number, data: Uint8Array): ArrayBuffer {
  const out = new Uint8Array(5 + data.byteLength);
  const view = new DataView(out.buffer);
  view.setUint8(0, FT.CHUNK);
  view.setUint32(1, index); // big-endian
  out.set(data, 5);
  return out.buffer;
}

export function decode(buf: ArrayBuffer): Frame {
  if (buf.byteLength < 1) throw new Error("Empty frame");
  const type = new Uint8Array(buf, 0, 1)[0];
  if (type === FT.CHUNK) {
    if (buf.byteLength < 5 || buf.byteLength - 5 > CHUNK_SIZE) throw new Error("Bad chunk size");
    const index = new DataView(buf).getUint32(1);
    return { kind: "chunk", index, data: new Uint8Array(buf, 5) };
  }
  if (
    type !== FT.META &&
    type !== FT.ACCEPT &&
    type !== FT.REJECT &&
    type !== FT.DONE &&
    type !== FT.CANCEL &&
    type !== FT.VERIFIED &&
    type !== FT.ACK &&
    type !== FT.RESULT
  ) {
    throw new Error(`Unsupported frame type: ${type}`);
  }
  const body = buf.byteLength > 1 ? JSON.parse(dec.decode(new Uint8Array(buf, 1))) : {};
  if (typeof body !== "object" || body === null) throw new Error("Bad control body");
  return { kind: "control", type, body };
}

export function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
