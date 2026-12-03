// File streaming: sink abstraction (disk or memory) and the receiver pipeline.
import { createSHA256, type IHasher } from "hash-wasm";
import * as P from "./protocol";

/** Where received bytes go. The File System Access sink writes straight to disk. */
export interface Sink {
  write(data: Uint8Array): Promise<void>;
  close(): Promise<void>;
  abort(): Promise<void>;
}

/** Chromium and Edge: writes straight to the user's chosen file, so RAM stays flat. */
export async function createFsSink(suggestedName: string): Promise<Sink> {
  const picker = (window as any).showSaveFilePicker;
  const handle = await picker({ suggestedName });
  const writable = await handle.createWritable();
  // Nothing is visible on disk until close(), and abort() discards everything.
  return {
    write: (d) => writable.write(d),
    close: () => writable.close(),
    abort: () => writable.abort(),
  };
}

/** Fallback for browsers without the picker (Firefox, Safari): buffers in memory, then downloads. */
export function createMemorySink(name: string, mime: string): Sink {
  const parts: Uint8Array[] = [];
  return {
    async write(d) {
      parts.push(d.slice());
    },
    async close() {
      const url = URL.createObjectURL(new Blob(parts as BlobPart[], { type: mime }));
      const a = document.createElement("a");
      a.href = url;
      a.download = name;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
      parts.length = 0;
    },
    async abort() {
      parts.length = 0;
    },
  };
}

/** Never trust a remote filename: strip paths, control characters, and leading dots. */
export function sanitizeName(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? "file";
  const cleaned = base.replace(/[\x00-\x1f<>:"|?*]/g, "_").replace(/^\.+/, "").slice(0, 200);
  return cleaned || "file";
}

export async function openSink(name: string, meta: P.Meta): Promise<Sink> {
  if ("showSaveFilePicker" in window) return createFsSink(name);
  const MEMORY_LIMIT = 2 * 1024 ** 3;
  if (meta.size > MEMORY_LIMIT) {
    throw new Error("This browser can't save files this large without the File System Access API");
  }
  return createMemorySink(name, meta.mime);
}

export interface ReceiverHooks {
  send(buf: ArrayBuffer): void;
  onProgress(done: number, total: number): void;
  onComplete(): void;
  onError(reason: string): void;
}

/**
 * Receiver pipeline. Work is queued so chunks are written strictly in order,
 * the hash is updated in the same order, and the final hash is checked before close().
 */
export class Receiver {
  private queue: Promise<void> = Promise.resolve();
  private received = 0;
  private failed = false;
  private receivedBytes = 0;

  private constructor(
    private meta: P.Meta,
    private sink: Sink,
    private hasher: IHasher,
    private hooks: ReceiverHooks
  ) {}

  static async create(meta: P.Meta, sink: Sink, hooks: ReceiverHooks): Promise<Receiver> {
    const hasher = await createSHA256();
    hasher.init();
    return new Receiver(meta, sink, hasher, hooks);
  }

  chunk(index: number, data: Uint8Array): void {
    this.enqueue(async () => {
      if (this.received >= this.meta.totalChunks) {
        throw new Error("Received more chunks than declared");
      }
      if (index !== this.received) {
        throw new Error("Chunks arrived out of order");
      }
      if (data.byteLength > P.CHUNK_SIZE) {
        throw new Error("Chunk too large");
      }

      const remaining = this.meta.size - this.receivedBytes;
      const expectedLength = Math.min(P.CHUNK_SIZE, remaining);
      if (data.byteLength !== expectedLength) {
        throw new Error("Chunk size does not match declared file size");
      }

      await this.sink.write(data);
      this.hasher.update(data);
      this.received++;
      this.receivedBytes += data.byteLength;

      if (this.received % 64 === 0) this.hooks.send(P.control(P.FT.ACK, { received: this.received }));
      if (this.received % 16 === 0 || this.received === this.meta.totalChunks) {
        this.hooks.onProgress(this.received, this.meta.totalChunks);
      }
    });
  }

  done(expectedSha256: string): void {
    this.enqueue(async () => {
      if (this.received !== this.meta.totalChunks) throw new Error("Transfer incomplete");
      if (this.receivedBytes !== this.meta.size) {
        throw new Error("Received byte count does not match declared file size");
      }
      const digest = this.hasher.digest("hex");
      if (digest !== expectedSha256) throw new Error("Integrity check failed: hash mismatch");
      await this.sink.close(); // only now does the file become visible
      this.hooks.onComplete();
    });
  }

  private enqueue(job: () => Promise<void>): void {
    this.queue = this.queue.then(async () => {
      if (this.failed) return;
      try {
        await job();
      } catch (e) {
        this.failed = true;
        await this.sink.abort().catch(() => {});
        this.hooks.onError(P.errText(e));
      }
    });
  }
}
