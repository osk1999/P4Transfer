// Session state machine. Connects the signaling, crypto, WebRTC and transfer modules.
// The UI only subscribes to snapshots and calls the public methods.
import { createSHA256 } from "hash-wasm";
import * as P from "./protocol";
import { SignalingClient, signalUrl, type ServerMsg } from "./signaling";
import {
  randomSecret,
  deriveRoomId,
  deriveSignalKey,
  SignalCipher,
  extractFingerprint,
  computeSas,
} from "./crypto";
import { buildRtcConfig, detectPath, type PathType } from "./rtc";
import { Receiver, openSink, sanitizeName, type Sink } from "./transfer";

export type Role = "sender" | "receiver";
export type Phase =
  | "idle"
  | "creating"
  | "waiting"
  | "joiner-pending"
  | "connecting"
  | "verify"
  | "awaiting-accept"
  | "awaiting-file"
  | "consent"
  | "transferring"
  | "done"
  | "error";

export interface Snapshot {
  phase: Phase;
  role?: Role;
  link?: string;
  path?: PathType;
  sas?: string;
  verifiedLocal?: boolean;
  file?: { name: string; size: number };
  progress: { done: number; total: number };
  savedAs?: string;
  error?: string;
}

const ERRORS: Record<string, string> = {
  exists: "That room already exists. Create a new link.",
  "not-found": "This link is invalid or has expired.",
  "room-full": "This link is already in use by another device.",
  "room-limit": "Too many open rooms from this network. Wait for one to close or expire before creating another.",
  "already-in-room": "This signaling connection is already in a room.",
  expired: "The session expired. Create a new link.",
  "rate-limited": "Too many requests. Wait a moment and try again.",
};

const WINDOW_CHUNKS = 256;         // sender may run 256 chunks (4 MiB) ahead of ACKs
const MAX_FILE_SIZE = 20 * 1024 ** 3;

type Listener = (s: Snapshot) => void;

export class TransferSession {
  private snap: Snapshot = { phase: "idle", progress: { done: 0, total: 0 } };
  private listeners = new Set<Listener>();

  private role?: Role;
  private roomId = "";
  private cipher?: SignalCipher;
  private sig?: SignalingClient;
  private unsubSig?: () => void;
  private pc?: RTCPeerConnection;
  private dc?: RTCDataChannel;
  private channelOpen = false;
  private remoteSet = false;
  private pendingIce: RTCIceCandidateInit[] = [];
  private sendQueue: Promise<void> = Promise.resolve();
  private inboundQueue: Promise<void> = Promise.resolve();

  private file?: File;
  private meta?: P.Meta;
  private receiver?: Receiver;
  private localVerified = false;
  private remoteVerified = false;
  private acked = 0;
  private ackWaiter?: () => void;
  private closed = false;

  constructor() {}

  subscribe(l: Listener): () => void {
    this.listeners.add(l);
    l(this.snap);
    return () => {
      this.listeners.delete(l);
    };
  }

  dispose(): void {
    this.cleanup();
    this.listeners.clear();
  }

  private set(patch: Partial<Snapshot>): void {
    this.snap = { ...this.snap, ...patch };
    for (const l of this.listeners) l(this.snap);
  }

  // ---------- Public actions ----------

  /** Sender: create a room, show the link, and wait for the receiver. */
  async startSending(file: File): Promise<void> {
    this.role = "sender";
    this.file = file;
    if (!this.guard()) return;
    if (file.size > MAX_FILE_SIZE) return this.fail("File is larger than 20 GiB.");

    const secret = randomSecret();
    this.roomId = await deriveRoomId(secret);
    this.cipher = new SignalCipher(await deriveSignalKey(secret), "sender");
    const link = `${location.origin}${location.pathname}#${secret}`;
    this.set({ phase: "creating", role: "sender", link, file: { name: file.name, size: file.size } });

    try {
      await this.connectSignaling();
      await this.sig!.request({ type: "create", roomId: this.roomId }, "created");
    } catch (e) {
      return this.fail(this.friendly(e));
    }
    this.set({ phase: "waiting" });
  }

  /** Receiver: join the room named by the secret from the link or QR code. */
  async joinWithSecret(secret: string): Promise<void> {
    this.role = "receiver";
    if (!this.guard()) return;
    this.roomId = await deriveRoomId(secret);
    this.cipher = new SignalCipher(await deriveSignalKey(secret), "receiver");
    this.set({ phase: "connecting", role: "receiver" });

    try {
      await this.connectSignaling();
      await this.sig!.request({ type: "join", roomId: this.roomId }, "joined");
    } catch (e) {
      this.fail(this.friendly(e));
    }
  }

  /** Sender: the user allowed the joiner, so create the offer. */
  async approveJoiner(): Promise<void> {
    if (this.snap.phase !== "joiner-pending") return;
    this.set({ phase: "connecting" });
    try {
      const pc = this.createPc();
      this.dc = pc.createDataChannel("file", { ordered: true });
      this.attachChannel(this.dc);
      await pc.setLocalDescription(await pc.createOffer());
      await this.relay({ kind: "sdp", type: "offer", sdp: pc.localDescription!.sdp });
    } catch (e) {
      this.fail(P.errText(e));
    }
  }

  /** Both users: did the short codes match? */
  confirmSas(match: boolean): void {
    if (this.snap.phase !== "verify") return;
    if (!match) {
      this.sendControl(P.FT.CANCEL, { reason: "sas-mismatch" });
      return this.fail("The codes didn't match. The connection may be intercepted, so the transfer was cancelled.");
    }
    this.localVerified = true;
    this.set({ verifiedLocal: true });
    this.sendControl(P.FT.VERIFIED);
    this.maybeReady();
  }

  async accept(): Promise<void> {
    const meta = this.meta;
    if (!meta || this.snap.phase !== "consent") return;
    if (!this.localVerified || !this.remoteVerified) {
      return this.fail("Cannot accept a file before both devices verify the SAS.");
    }
    let sink: Sink;
    try {
      sink = await openSink(sanitizeName(meta.name), meta);
    } catch (e) {
      this.sendControl(P.FT.REJECT);
      return this.fail(`Couldn't open a save location: ${P.errText(e)}`);
    }
    if (this.snap.phase !== "consent" || !this.localVerified || !this.remoteVerified) {
      await this.abortSink(sink);
      return;
    }
    this.receiver = await Receiver.create(meta, sink, {
      send: (buf) => this.dc?.send(buf),
      onProgress: (done, total) => this.set({ progress: { done, total } }),
      onComplete: () => {
        this.set({ phase: "done", savedAs: sanitizeName(meta.name) });
        this.sendControl(P.FT.RESULT, { ok: true });
        setTimeout(() => this.cleanup(), 1000);
      },
      onError: (reason) => {
        this.sendControl(P.FT.RESULT, { ok: false, reason });
        this.fail(reason);
      },
    });
    if (this.snap.phase !== "consent" || !this.localVerified || !this.remoteVerified) {
      this.receiver = undefined;
      await this.abortSink(sink);
      return;
    }
    this.set({ phase: "transferring", progress: { done: 0, total: meta.totalChunks } });
    this.sendControl(P.FT.ACCEPT);
  }

  decline(): void {
    this.sendControl(P.FT.REJECT);
    this.fail("You declined the file.");
  }

  cancel(): void {
    this.sendControl(P.FT.CANCEL, { reason: "user" });
    this.fail("Transfer cancelled.");
  }

  // ---------- Signaling ----------

  private async connectSignaling(): Promise<void> {
    this.sig = await SignalingClient.connect(signalUrl());
    this.unsubSig = this.sig.on((m) => this.onServer(m));
  }

  private onServer(m: ServerMsg): void {
    switch (m.type) {
      case "peer-joined":
        if (this.role === "sender" && this.snap.phase === "waiting") this.set({ phase: "joiner-pending" });
        break;
      case "peer-left":
        // Before a PeerConnection exists, the other side leaving means the attempt is over.
        // After that, the connection state and data channel decide what happens.
        if (!this.pc) this.fail("The other device left before connecting.");
        break;
      case "relay":
        this.inboundQueue = this.inboundQueue.then(() => this.handleRelay(m.payload ?? ""));
        break;
      case "error":
        this.fail(this.friendly(new Error(m.code)));
        break;
    }
  }

  /** Encrypts and sends one signaling payload. Queued so sequence numbers stay in order. */
  private  relay(payload: object): Promise<void> {
    const job = this.sendQueue.then(async () => {
      const envelope = await this.cipher!.seal(payload);
      this.sig?.send({ type: "relay", payload: envelope });
    });
    this.sendQueue = job.catch((e) => this.fail(P.errText(e)));
    return job;
  }

  private async handleRelay(envelope: string): Promise<void> {
    let msg: Record<string, any>;
    try {
      msg = await this.cipher!.open(envelope);
    } catch {
      return this.fail("A signaling message failed verification. The link may be wrong, or the connection was tampered with.");
    }
    try {
      if (msg.kind === "ice") {
        if (this.remoteSet) await this.pc!.addIceCandidate(msg.candidate);
        else this.pendingIce.push(msg.candidate);
        return;
      }
      if (msg.kind === "sdp") {
        const pc = this.pc ?? this.createPc(); // receiver creates its PC when the offer arrives
        await pc.setRemoteDescription({ type: msg.type as RTCSdpType, sdp: msg.sdp });
        this.remoteSet = true;
        for (const c of this.pendingIce.splice(0)) await pc.addIceCandidate(c);
        if (msg.type === "offer") {
          await pc.setLocalDescription(await pc.createAnswer());
          await this.relay({ kind: "sdp", type: "answer", sdp: pc.localDescription!.sdp });
          this.set({ phase: "connecting" });
        }
      }
    } catch (e) {
      this.fail(P.errText(e));
    }
  }

  // ---------- WebRTC ----------

  private createPc(): RTCPeerConnection {
    const pc = new RTCPeerConnection(buildRtcConfig());
    pc.onicecandidate = (e) => {
      if (e.candidate) this.relay({ kind: "ice", candidate: e.candidate.toJSON() }).catch(() => {});
    };
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === "failed") {
        this.fail("Couldn't connect directly. Refresh and try again.");
      }
    };
    pc.ondatachannel = (e) => {
      this.dc = e.channel;
      this.attachChannel(e.channel);
    };
    this.pc = pc;
    return pc;
  }

  private attachChannel(dc: RTCDataChannel): void {
    dc.binaryType = "arraybuffer";
    dc.onopen = () => {
      this.onChannelOpen().catch((e) => this.fail(P.errText(e)));
    };
    dc.onmessage = (e) => this.onFrame(e.data as ArrayBuffer);
    dc.onclose = () => {
      if (this.snap.phase !== "done" && this.snap.phase !== "error") {
        this.fail("The connection closed before the transfer finished.");
      }
    };
  }

  private async onChannelOpen(): Promise<void> {
    this.channelOpen = true;
    // Signaling is no longer needed. The DTLS channel is up.
    this.unsubSig?.();
    this.sig?.close();

    const pc = this.pc!;
    const path = await detectPath(pc);
    const sas = await computeSas(
      extractFingerprint(pc.localDescription!.sdp),
      extractFingerprint(pc.remoteDescription!.sdp),
      this.roomId
    );
    this.set({ phase: "verify", path, sas });
  }

  // ---------- Data channel frames ----------

  private onFrame(buf: ArrayBuffer): void {
    let f: P.Frame;
    try {
      f = P.decode(buf);
    } catch (e) {
      return this.fail(`Received a malformed frame: ${P.errText(e)}`);
    }
    if (f.kind === "chunk") {
      if (this.role !== "receiver" || this.snap.phase !== "transferring" || !this.receiver) {
        return this.fail("Received file data before the transfer was accepted.");
      }
      this.receiver.chunk(f.index, f.data);
      return;
    }
    switch (f.type) {
      case P.FT.VERIFIED:
        this.remoteVerified = true;
        this.maybeReady();
        break;
      case P.FT.META:
        if (this.role === "receiver") this.onMeta(f.body as P.Meta);
        else this.fail("Received file details in an invalid session.");
        break;
      case P.FT.ACCEPT:
        if (
          this.role !== "sender" ||
          this.snap.phase !== "awaiting-accept" ||
          !this.localVerified ||
          !this.remoteVerified ||
          !this.file
        ) {
          return this.fail("Received acceptance before SAS verification was complete.");
        }
        this.set({
          phase: "transferring",
          progress: { done: 0, total: Math.ceil(this.file.size / P.CHUNK_SIZE) },
        });
        this.streamFile().catch((e) => this.fail(P.errText(e)));
        break;
      case P.FT.REJECT:
        this.fail("The receiver declined the file.");
        break;
      case P.FT.ACK:
        this.acked = Number(f.body.received) || 0;
        this.ackWaiter?.();
        this.ackWaiter = undefined;
        break;
      case P.FT.DONE:
        this.receiver?.done(String(f.body.sha256));
        break;
      case P.FT.RESULT:
        if (f.body.ok) {
          this.set({ phase: "done" });
          setTimeout(() => this.cleanup(), 1000);
        } else {
          this.fail(String(f.body.reason ?? "The transfer failed on the other side."));
        }
        break;
      case P.FT.CANCEL:
        this.fail("The other side cancelled the transfer.");
        break;
      default:
        this.fail(`Received unsupported frame type: ${f.type}`);
    }
  }

  private maybeReady(): void {
    if (this.snap.phase !== "verify") return;
    if (!(this.localVerified && this.remoteVerified)) return;
    if (this.role === "sender") {
      this.set({ phase: "awaiting-accept" });
      this.sendMeta();
    } else {
      this.set({ phase: "awaiting-file" });
    }
  }

  private sendMeta(): void {
    const f = this.file!;
    const meta: P.Meta = {
      name: f.name,
      size: f.size,
      mime: f.type || "application/octet-stream",
      chunkSize: P.CHUNK_SIZE,
      totalChunks: Math.ceil(f.size / P.CHUNK_SIZE),
    };
    this.dc!.send(P.control(P.FT.META, meta));
  }

  private onMeta(meta: P.Meta): void {
    if (
      this.snap.phase !== "awaiting-file" ||
      !this.localVerified ||
      !this.remoteVerified
    ) {
      return this.fail("Received file details before SAS verification was complete.");
    }
    const valid =
      typeof meta.name === "string" &&
      Number.isSafeInteger(meta.size) &&
      meta.size >= 0 &&
      meta.size <= MAX_FILE_SIZE &&
      meta.chunkSize === P.CHUNK_SIZE &&
      meta.totalChunks === Math.ceil(meta.size / P.CHUNK_SIZE);
    if (!valid) return this.fail("Received invalid file details. Transfer refused.");
    this.meta = meta;
    this.set({ phase: "consent", file: { name: sanitizeName(meta.name), size: meta.size } });
  }

  /** Sender: stream chunks while respecting the receiver's ACKs and the local send buffer. */
  private async streamFile(): Promise<void> {
    const file = this.file!;
    const dc = this.dc!;
    const total = Math.ceil(file.size / P.CHUNK_SIZE);
    const hasher = await createSHA256();
    hasher.init();
    dc.bufferedAmountLowThreshold = 256 * 1024;
    this.set({ phase: "transferring", progress: { done: 0, total } });

    for (let i = 0; i < total; i++) {
      while (i - this.acked >= WINDOW_CHUNKS) {
        if (this.closed) throw new Error("Session closed");
        await new Promise<void>((r) => (this.ackWaiter = r));
      }
      if (dc.bufferedAmount > 1024 * 1024) {
        await new Promise<void>((r) => dc.addEventListener("bufferedamountlow", () => r(), { once: true }));
      }
      const data = new Uint8Array(await file.slice(i * P.CHUNK_SIZE, (i + 1) * P.CHUNK_SIZE).arrayBuffer());
      hasher.update(data);
      dc.send(P.chunk(i, data));
      if ((i + 1) % 16 === 0 || i + 1 === total) this.set({ progress: { done: i + 1, total } });
    }
    dc.send(P.control(P.FT.DONE, { sha256: hasher.digest("hex") }));
  }

  // ---------- Helpers ----------

  private guard(): boolean {
    if (!window.isSecureContext) {
      this.fail("Open this app over HTTPS or localhost. Browsers block WebRTC and encryption otherwise.");
      return false;
    }
    return true;
  }

  private sendControl(type: number, body?: object): void {
    if (this.dc?.readyState === "open") this.dc.send(P.control(type, body));
  }

  private async abortSink(sink: Sink): Promise<void> {
    try {
      await sink.abort();
    } catch (e) {
      this.fail(`Couldn't discard the incomplete file: ${P.errText(e)}`);
    }
  }

  private friendly(e: unknown): string {
    const code = P.errText(e);
    return ERRORS[code] ?? code;
  }

  fail(message: string): void {
    if (this.snap.phase === "error" || this.snap.phase === "done") return;
    this.set({ phase: "error", error: message });
    this.cleanup();
  }

  private cleanup(): void {
    this.closed = true;
    this.ackWaiter?.();
    this.ackWaiter = undefined;
    this.unsubSig?.();
    this.unsubSig = undefined;
    this.sig?.close();
    this.sig = undefined;
    try {
      this.dc?.close();
    } catch {
      /* already closed */
    }
    try {
      this.pc?.close();
    } catch {
      /* already closed */
    }
    this.receiver = undefined;
    this.file = undefined;
    this.meta = undefined;
  }
}
