import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import QRCode from "qrcode";
import { TransferSession, type Snapshot } from "./lib/session";
import { SECRET_RE } from "./lib/crypto";
import { CHUNK_SIZE } from "./lib/protocol";

// Read and clear the secret once, at module load, so it never stays in the address bar.
function readIncomingSecret(): string | null {
  const s = location.hash.slice(1);
  if (!s) return null;
  history.replaceState(null, "", location.pathname + location.search);
  return SECRET_RE.test(s) ? s : null;
}
const incomingSecret = readIncomingSecret();

type View = "home" | "send" | "receive";
type Theme = "light" | "dark";
const EMPTY: Snapshot = { phase: "idle", progress: { done: 0, total: 0 } };

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(v < 10 ? 1 : 0)} ${units[i]}`;
}

/** Owns one TransferSession for the lifetime of a view. */
function useSession() {
  const ref = useRef<TransferSession | null>(null);
  if (ref.current === null) ref.current = new TransferSession();
  const session = ref.current;
  const [snap, setSnap] = useState<Snapshot>(EMPTY);
  useEffect(() => {
    const unsub = session.subscribe(setSnap);
    return () => {
      unsub();
      session.dispose();
    };
  }, [session]);
  return { session, snap };
}

export default function App() {
  const [view, setView] = useState<View>(incomingSecret ? "receive" : "home");
  const [theme, setTheme] = useState<Theme>(() =>
    window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light",
  );

  useLayoutEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);

  return (
    <div className="shell">
      <header>
        <h1>P4Transfer</h1>
        <span className="tag">End-to-end encrypted · nothing stored on a server</span>
        <button
          className="theme-toggle ghost"
          type="button"
          aria-label={`Switch to ${theme === "dark" ? "light" : "dark"} mode`}
          aria-pressed={theme === "dark"}
          onClick={() => setTheme(theme === "dark" ? "light" : "dark")}
        >
          <span aria-hidden="true">{theme === "dark" ? "☀ " : "☾ "}</span>
          {theme === "dark" ? "Light mode" : "Dark mode"}
        </button>
      </header>

      {!window.isSecureContext && (
        <div className="banner">
          Open this app over HTTPS or localhost. WebRTC and encryption are unavailable here.
        </div>
      )}

      {view === "home" && (
        <Home go={setView} />
      )}
      {view === "send" && <SendView back={() => setView("home")} />}
      {view === "receive" && (
        <ReceiveView back={() => setView("home")} />
      )}
    </div>
  );
}

function Home(props: {
  go: (v: View) => void;
}) {
  return (
    <main className="home">
      <button className="choice" onClick={() => props.go("send")}>
        <h2>Send a file</h2>
        <p>Create a link and QR code for the receiver.</p>
      </button>
      <button className="choice" onClick={() => props.go("receive")}>
        <h2>Receive a file</h2>
        <p>Open the link or scan the QR code from the sender.</p>
      </button>
    </main>
  );
}

function SendView({ back }: { back: () => void }) {
  const { session, snap } = useSession();
  const [file, setFile] = useState<File | null>(null);
  const [qr, setQr] = useState("");
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (snap.link) void QRCode.toDataURL(snap.link, { width: 240, margin: 1 }).then(setQr);
  }, [snap.link]);

  return (
    <section className="card">
      <h2>Send a file</h2>

      {snap.phase === "idle" && (
        <div className="stack">
          <input type="file" onChange={(e) => setFile(e.target.files?.[0] ?? null)} />
          {file && (
            <p className="muted">
              {file.name} · {formatBytes(file.size)}
            </p>
          )}
          <button disabled={!file} onClick={() => file && void session.startSending(file)}>
            Create secure link
          </button>
        </div>
      )}

      {(snap.phase === "creating" || snap.phase === "waiting") && snap.link && (
        <div className="stack share">
          {qr && <img src={qr} alt="QR code for the transfer link" width={240} height={240} />}
          <input readOnly value={snap.link} onFocus={(e) => e.target.select()} />
          <button
            onClick={() => {
              void navigator.clipboard.writeText(snap.link!);
              setCopied(true);
            }}
          >
            {copied ? "Copied" : "Copy link"}
          </button>
          <p className="muted">
            Waiting for the receiver. Share the QR code or link through a channel you trust.
          </p>
        </div>
      )}

      {snap.phase === "joiner-pending" && (
        <div className="prompt">
          <p>
            <b>Someone opened your link.</b> Allow them to connect?
          </p>
          <div className="row">
            <button onClick={() => void session.approveJoiner()}>Allow</button>
            <button className="ghost" onClick={() => session.cancel()}>
              Deny
            </button>
          </div>
        </div>
      )}

      <Status snap={snap} session={session} />
      <Footer back={back} />
    </section>
  );
}

function ReceiveView({ back }: { back: () => void }) {
  const { session, snap } = useSession();
  const [value, setValue] = useState("");
  const [err, setErr] = useState("");
  const started = useRef(false);

  const join = (secret: string) => {
    if (started.current) return;
    started.current = true;
    void session.joinWithSecret(secret);
  };

  // Auto-join when the page was opened from a link or QR code.
  useEffect(() => {
    if (incomingSecret) join(incomingSecret);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <section className="card">
      <h2>Receive a file</h2>

      {snap.phase === "idle" && (
        <div className="stack">
          <input
            placeholder="Paste the link from the sender"
            value={value}
            onChange={(e) => {
              setValue(e.target.value);
              setErr("");
            }}
          />
          {err && <p className="error">{err}</p>}
          <button
            onClick={() => {
              const secret = value.trim().split("#").pop() ?? "";
              if (!SECRET_RE.test(secret)) return setErr("That doesn't look like a valid link.");
              join(secret);
            }}
          >
            Join
          </button>
        </div>
      )}

      <Status snap={snap} session={session} />
      <Footer back={back} />
    </section>
  );
}

function Status({ snap, session }: { snap: Snapshot; session: TransferSession }) {
  switch (snap.phase) {
    case "connecting":
      return <Notice>Connecting directly to the other device…</Notice>;
    case "verify":
      return <VerifyBox snap={snap} session={session} />;
    case "awaiting-accept":
      return <Notice>Verified. Waiting for the receiver to accept…</Notice>;
    case "awaiting-file":
      return <Notice>Verified. Waiting for the file…</Notice>;
    case "consent":
      return <Consent snap={snap} session={session} />;
    case "transferring":
      return <Progress snap={snap} />;
    case "done":
      return (
        <Notice tone="ok">
          {snap.savedAs
            ? `Saved as ${snap.savedAs}. Integrity verified ✓`
            : "Sent. The receiver verified the file ✓"}
        </Notice>
      );
    case "error":
      return <Notice tone="error">{snap.error}</Notice>;
    default:
      return null;
  }
}

function VerifyBox({ snap, session }: { snap: Snapshot; session: TransferSession }) {
  const how =
    snap.path === "relayed" ? "through a relay (TURN)" : snap.path === "direct" ? "directly" : "";
  return (
    <div className="prompt">
      <p>Connected {how}. Check that this code matches the one on the other screen:</p>
      <div className="sas">{snap.sas}</div>
      {snap.verifiedLocal ? (
        <p className="muted">Waiting for the other device to confirm…</p>
      ) : (
        <div className="row">
          <button onClick={() => session.confirmSas(true)}>Codes match</button>
          <button className="ghost" onClick={() => session.confirmSas(false)}>
            They differ
          </button>
        </div>
      )}
    </div>
  );
}

function Consent({ snap, session }: { snap: Snapshot; session: TransferSession }) {
  return (
    <div className="prompt">
      <p>
        <b>{snap.file?.name}</b> ({formatBytes(snap.file?.size ?? 0)}) is ready to receive.
      </p>
      <div className="row">
        <button onClick={() => void session.accept()}>Accept and save</button>
        <button className="ghost" onClick={() => session.decline()}>
          Decline
        </button>
      </div>
    </div>
  );
}

function Progress({ snap }: { snap: Snapshot }) {
  const { done, total } = snap.progress;
  const pct = total ? Math.round((done / total) * 100) : 0;
  const size = snap.file?.size ?? 0;
  return (
    <div className="stack">
      <p>
        {snap.role === "sender" ? "Sending" : "Receiving"} {snap.file?.name} · {pct}%
      </p>
      <div className="bar">
        <div style={{ width: `${pct}%` }} />
      </div>
      <p className="muted">
        {formatBytes(Math.min(done * CHUNK_SIZE, size))} of {formatBytes(size)} ·{" "}
        {snap.path === "relayed" ? "relayed via TURN" : "direct"}
      </p>
    </div>
  );
}

function Notice({ children, tone }: { children: ReactNode; tone?: "ok" | "error" }) {
  return <p className={`notice ${tone ?? ""}`}>{children}</p>;
}

function Footer({ back }: { back: () => void }) {
  return (
    <div className="footer">
      <button className="ghost" onClick={back}>
        ← Back
      </button>
    </div>
  );
}
