// WebSocket client for the signaling server. It only moves messages and never reads payloads.

export interface ServerMsg {
  type: string;
  payload?: string;
  code?: string;
}

type Handler = (m: ServerMsg) => void;

export function signalUrl(): string {
  const proto = location.protocol === "https:" ? "wss" : "ws";
  return `${proto}://${location.host}/ws`;
}

export class SignalingClient {
  private handlers = new Set<Handler>();

  private constructor(private ws: WebSocket) {
    ws.onmessage = (ev) => {
      const m = JSON.parse(ev.data as string) as ServerMsg;
      for (const h of this.handlers) h(m);
    };
    ws.onclose = () => {
      for (const h of this.handlers) h({ type: "closed" });
    };
  }

  static connect(url: string): Promise<SignalingClient> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url);
      const timer = setTimeout(() => {
        ws.close();
        reject(new Error("Couldn't reach the signaling server"));
      }, 8000);
      ws.onopen = () => {
        clearTimeout(timer);
        resolve(new SignalingClient(ws));
      };
      ws.onerror = () => {
        clearTimeout(timer);
        reject(new Error("Couldn't reach the signaling server"));
      };
    });
  }

  on(h: Handler): () => void {
    this.handlers.add(h);
    return () => {
      this.handlers.delete(h);
    };
  }

  send(msg: object): void {
    this.ws.send(JSON.stringify(msg));
  }

  /** Sends a message and resolves on the matching acknowledgement, or rejects on error. */
  request(msg: object, ack: string): Promise<ServerMsg> {
    return new Promise((resolve, reject) => {
      const off = this.on((m) => {
        if (m.type === ack) {
          off();
          resolve(m);
        } else if (m.type === "error") {
          off();
          reject(new Error(m.code ?? "error"));
        }
      });
      this.send(msg);
    });
  }

  close(): void {
    this.ws.close();
  }
}
