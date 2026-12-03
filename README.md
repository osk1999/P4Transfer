# P2P Transfer (frontend + signaling)

Browser-to-browser file transfer over WebRTC. Files never touch a server. The server only
relays encrypted setup messages (SDP and ICE) and serves the app.

## 1. What you need installed

| Tool | Version | Why | Install |
|---|---|---|---|
| **Node.js** | 20 LTS or newer | Builds the app (Vite) and runs the signaling server | https://nodejs.org or `nvm install 20` |
| **npm** | comes with Node | Installs packages | included |
| **Git** (optional) | any | Version control | https://git-scm.com |
| **Docker** (optional) | 24+ | Container deployment, and the TURN server | https://docs.docker.com/get-docker |
| **cloudflared** (optional) | any | Free public HTTPS URL for demos | https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/ |

Browsers: **Chrome or Edge** are recommended (they support saving straight to disk).
Firefox and Safari work too, but received files are held in memory (up to 2 GB) and then downloaded.

Verify Node: `node -v` (should print v20 or higher).

## 2. Project layout

```
server/index.js        Signaling (WebSocket /ws) + static file server (Express)
src/App.tsx            UI: Home, Send, Receive, verification and progress views
src/lib/session.ts     State machine: pairing, WebRTC setup, transfer orchestration
src/lib/crypto.ts      HKDF key derivation, AES-GCM signaling envelope, SAS
src/lib/signaling.ts   WebSocket client for the signaling server
src/lib/rtc.ts         RTCPeerConnection config (STUN/TURN), direct-vs-relayed detection
src/lib/protocol.ts    Binary frame format (META, CHUNK, DONE, ACK, ...)
src/lib/transfer.ts    Save sinks (disk or memory), ordered receiver with hash check
```

## 3. Install

```bash
cd p2p-transfer
npm install          # creates node_modules/ and package-lock.json
npm run typecheck    # optional: checks TypeScript
```

## 4. Run in development

Two terminals from the project folder:

```bash
# Terminal 1: signaling server on :8080
npm run dev:server

# Terminal 2: Vite dev server on :5173 (proxies /ws to :8080)
npm run dev
```

Open **http://localhost:5173** in two windows. Use a normal window and an incognito window,
or two different browsers, so the two peers have separate state.

Test: window A chooses a file and creates a link. Window B opens the link (copy it, paste it
into the Receive page, or use a second device after the public demo setup in section 6).
Window A clicks **Allow**, both show the same six-digit code, both click **Codes match**,
window B accepts and picks a save location.

## 5. Build and run in production (single origin)

```bash
npm run build        # type-checks, then writes dist/
npm start            # serves dist/ and /ws on http://localhost:8080
```

`localhost` counts as a secure context, so WebRTC and Web Crypto work without HTTPS.

## 6. Public access and demos

WebRTC, Web Crypto and the save picker all need HTTPS (or localhost). Two free options:

**A. Cloudflare Tunnel (quickest, from your own machine)**

```bash
npm run build && npm start          # terminal 1
cloudflared tunnel --url http://localhost:8080   # terminal 2
```

It prints an `https://<random>.trycloudflare.com` address. The app uses the page's own origin
for signaling (`wss://` is chosen automatically), so no config is needed. Your machine must
stay on during the demo.

**B. Docker (portable, deployable to any container host)**

```bash
docker compose up -d --build        # app on http://localhost:8080
```

Put the image on a free container host (Render, Fly.io, Railway or similar) and make sure it
supports WebSockets and HTTPS. Free tiers change, so check current limits.

## 7. Configuration

Set these before building (`.env` for local builds, or `--build-arg` / `docker-compose.yml`
for Docker). `VITE_*` values are baked into the JavaScript at build time.

| Variable | Default | Purpose |
|---|---|---|
| `VITE_SIGNAL_URL` | empty (same origin `/ws`) | Point to a separate signaling server if you host one elsewhere |
| `VITE_STUN_URLS` | `stun:stun.l.google.com:19302` | Comma-separated STUN servers, used to learn public addresses |
| `VITE_TURN_URL` | empty (disabled) | TURN relay, e.g. `turn:host:3478?transport=udp`. Needed for relay fallback and "Force TURN relay" |
| `VITE_TURN_USERNAME` / `VITE_TURN_CREDENTIAL` | empty | TURN login. Static values are for testing only, because anyone can read them from the bundle |

Copy `.env.example` to `.env` to start.

## 8. Optional TURN relay (for the direct-vs-relayed evaluation)

TURN is only needed when a direct connection fails. It's optional in the project spec.

Run coturn on a Linux machine (or on any host with a public IP):

```bash
docker compose --profile turn up -d coturn
```

Then build the app with:

```
VITE_TURN_URL=turn:<host-ip>:3478?transport=udp
VITE_TURN_USERNAME=demo
VITE_TURN_CREDENTIAL=demo-password
```

Tick **Force TURN relay** on the Home page on one or both sides, then check the path badge
("relayed via TURN" vs "direct"). Docker Desktop on macOS and Windows doesn't support host
networking, so run coturn natively there, or use a Linux VM. For production, replace the
static TURN login with short-lived REST credentials generated by the server (coturn
`use-auth-secret`).

## 9. Browser and network notes

- **Same machine:** works with host candidates. Use two windows.
- **Different networks:** STUN handles most home routers. Symmetric NATs and some corporate or
  mobile networks need TURN. If the connection fails, the app says so.
- **Mobile:** the page works on phones, but Chromium-based browsers are the most reliable.
- **mDNS:** browsers hide local IPs behind `.local` names. Some networks block this, which can
  slow down same-LAN connections.

## 10. Troubleshooting

| Symptom | Likely cause and fix |
|---|---|
| Banner: "Open over HTTPS or localhost" | You're on `http://<LAN-IP>`. Use localhost, or a tunnel. |
| "Couldn't reach the signaling server" | `npm run dev:server` isn't running (dev), or `npm start` isn't running (prod). |
| "This link is invalid or has expired" | Rooms live for 5 minutes and are single-use. Create a new link. |
| "This link is already in use" | A third device opened the link. Rooms hold two peers only. |
| "Couldn't connect directly" | Enable Force TURN relay if TURN is configured, or check the network. |
| "Verification codes didn't match" | Possible interception, or the two screens showed different codes. Start over. |
| Hash mismatch | The file was corrupted or tampered with. Nothing is saved (the sink is aborted). |

## 11. Security notes for the report

- The secret lives in the URL `#fragment`, which browsers never send to servers or referrers
  (`Referrer-Policy: no-referrer` is set too).
- Signaling payloads are AES-GCM encrypted with a key derived from the secret. The server
  can't read or change them, and replays or reflections are rejected by sequence numbers.
- The data channel uses DTLS, which the browser provides. The SAS check confirms that both
  DTLS fingerprints came from the two intended browsers.
- The server sets a Content-Security-Policy and never logs payloads. Rooms are held only in memory.
- Signaling allows at most 10 open WebSockets and 30 connection attempts per minute per client IP.
  Exceeding the attempt limit bans that IP for one minute. Connections must create or join a room
  within 10 seconds or are closed; this prevents idle sockets from occupying connection slots.
  Each IP may own at most 5 open rooms at a time; rooms are released when destroyed, either peer
  leaves, or their five-minute lifetime expires. Exceeding that limit bans the IP for one minute
  and closes its existing signaling connections. A connection can belong to only one room.
  Behind a reverse proxy, Node.js may only see the proxy address, causing clients to share the limit.
  The server does not trust forwarded IP headers.
- Known limits: the static JS is trusted (serve it over HTTPS and open source), IPs are visible
  to the other peer and to STUN and TURN, and the SAS check only works when users actually compare it.
