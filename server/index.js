// Signaling + static hosting in one process.
// Relays opaque, client-encrypted blobs between exactly two peers per room.
// Keeps no database and never logs payloads.
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import { WebSocketServer } from "ws";

const here = path.dirname(fileURLToPath(import.meta.url));
const DIST = path.join(here, "..", "dist");
const PORT = Number(process.env.PORT ?? 8080);
const ROOM_TTL_MS = 5 * 60 * 1000;
const MAX_MSGS_PER_SEC = 30;
const MAX_WS_CONNECTIONS_PER_IP = 10;
const MAX_WS_CONNECTION_ATTEMPTS_PER_MINUTE = 30;
const MAX_OPEN_ROOMS_PER_IP = 5;
const WS_CONNECTION_WINDOW_MS = 60 * 1000;
const IP_BAN_MS = 60 * 1000;
const INITIAL_ACTION_TIMEOUT_MS = 10 * 1000;
const ROOM_ID_RE = /^[A-Za-z0-9_-]{16,64}$/;

/** roomId -> { peers: WebSocket[], timer } */
const rooms = new Map();
/** IP -> number of currently open WebSockets */
const activeConnectionsByIp = new Map();
/** IP -> number of currently open rooms created by that IP */
const openRoomsByIp = new Map();
/** IP -> { count, resetAt, bannedUntil, timer } */
const connectionAttemptsByIp = new Map();
const clientIps = new WeakMap();

const app = express();
app.disable("x-powered-by");
app.use((req, res, next) => {
  res.setHeader(
    "Content-Security-Policy",
    "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; " +
      "img-src 'self' data: blob:; connect-src 'self' ws: wss:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'"
  );
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Permissions-Policy", "camera=(), microphone=()");
  next();
});

if (!fs.existsSync(DIST)) console.warn("No dist/ folder found. Run `npm run build` first.");
app.use(express.static(DIST, { maxAge: "1h" }));

const server = http.createServer(app);
const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });

function send(ws, obj) {
  if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(obj));
}

function removeRoom(roomId) {
  const room = rooms.get(roomId);
  if (!room) return null;
  clearTimeout(room.timer);
  rooms.delete(roomId);
  const openRooms = openRoomsByIp.get(room.ownerIp) ?? 0;
  if (openRooms <= 1) openRoomsByIp.delete(room.ownerIp);
  else openRoomsByIp.set(room.ownerIp, openRooms - 1);
  return room;
}

function leave(roomId, ws) {
  const room = removeRoom(roomId); // single-use: the room dies when either side leaves
  if (!room) return;
  for (const p of room.peers) if (p !== ws) send(p, { type: "peer-left" });
}

function banIp(ip) {
  const now = Date.now();
  let attempts = connectionAttemptsByIp.get(ip);
  if (!attempts) {
    attempts = {
      count: 0,
      resetAt: now + WS_CONNECTION_WINDOW_MS,
      bannedUntil: 0,
      timer: null,
    };
    connectionAttemptsByIp.set(ip, attempts);
  }

  attempts.bannedUntil = now + IP_BAN_MS;
  clearTimeout(attempts.timer);
  attempts.timer = setTimeout(() => {
    if (connectionAttemptsByIp.get(ip) === attempts) connectionAttemptsByIp.delete(ip);
  }, IP_BAN_MS);
  attempts.timer.unref();

  for (const client of wss.clients) {
    if (clientIps.get(client) === ip) client.close(1008, "ip-banned");
  }
}

function isConnectionRateLimited(ip) {
  const now = Date.now();
  let attempts = connectionAttemptsByIp.get(ip);
  if (attempts?.bannedUntil > now) return true;

  if (!attempts || now >= attempts.resetAt) {
    if (attempts) clearTimeout(attempts.timer);
    attempts = {
      count: 0,
      resetAt: now + WS_CONNECTION_WINDOW_MS,
      bannedUntil: 0,
      timer: null,
    };
    connectionAttemptsByIp.set(ip, attempts);
    attempts.timer = setTimeout(() => {
      if (connectionAttemptsByIp.get(ip) === attempts) connectionAttemptsByIp.delete(ip);
    }, WS_CONNECTION_WINDOW_MS);
    attempts.timer.unref();
  }

  if (attempts.count >= MAX_WS_CONNECTION_ATTEMPTS_PER_MINUTE) {
    banIp(ip);
    return true;
  }

  attempts.count++;
  return false;
}

server.on("upgrade", (request, socket, head) => {
  if (request.url?.split("?", 1)[0] !== "/ws") {
    socket.destroy();
    return;
  }

  const ip = request.socket.remoteAddress ?? "unknown";
  if (
    isConnectionRateLimited(ip) ||
    (activeConnectionsByIp.get(ip) ?? 0) >= MAX_WS_CONNECTIONS_PER_IP
  ) {
    socket.end("HTTP/1.1 429 Too Many Requests\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
    return;
  }

  wss.handleUpgrade(request, socket, head, (ws) => {
    wss.emit("connection", ws, request);
  });
});

wss.on("connection", (ws, request) => {
  const ip = request.socket.remoteAddress ?? "unknown";
  clientIps.set(ws, ip);
  activeConnectionsByIp.set(ip, (activeConnectionsByIp.get(ip) ?? 0) + 1);

  let roomId = null;
  let count = 0;
  const ticker = setInterval(() => (count = 0), 1000);
  const initialActionTimer = setTimeout(() => {
    if (!roomId) ws.close(1008, "initial-action-timeout");
  }, INITIAL_ACTION_TIMEOUT_MS);
  initialActionTimer.unref();

  ws.on("close", () => {
    clearTimeout(initialActionTimer);
    const active = activeConnectionsByIp.get(ip) ?? 0;
    if (active <= 1) activeConnectionsByIp.delete(ip);
    else activeConnectionsByIp.set(ip, active - 1);
  });

  ws.on("message", (raw) => {
    if (++count > MAX_MSGS_PER_SEC) return ws.close(1008, "rate-limited");

    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return send(ws, { type: "error", code: "bad-json" });
    }

    if (
      typeof msg !== "object" ||
      msg === null ||
      Array.isArray(msg) ||
      typeof msg.type !== "string"
    ) {
      return send(ws, { type: "error", code: "bad-message" });
    }

    switch (msg.type) {
      case "create": {
        if (!ROOM_ID_RE.test(msg.roomId ?? "")) return send(ws, { type: "error", code: "bad-room" });
        if (roomId) return send(ws, { type: "error", code: "already-in-room" });
        if (rooms.has(msg.roomId)) return send(ws, { type: "error", code: "exists" });
        if ((openRoomsByIp.get(ip) ?? 0) >= MAX_OPEN_ROOMS_PER_IP) {
          send(ws, { type: "error", code: "room-limit" });
          banIp(ip);
          return;
        }
        const id = msg.roomId;
        const timer = setTimeout(() => {
          const r = removeRoom(id);
          r?.peers.forEach((p) => {
            send(p, { type: "error", code: "expired" });
            p.close();
          });
        }, ROOM_TTL_MS);
        rooms.set(id, { peers: [ws], timer, ownerIp: ip });
        openRoomsByIp.set(ip, (openRoomsByIp.get(ip) ?? 0) + 1);
        roomId = id;
        clearTimeout(initialActionTimer);
        return send(ws, { type: "created" });
      }

      case "join": {
        if (!ROOM_ID_RE.test(msg.roomId ?? "")) return send(ws, { type: "error", code: "bad-room" });
        if (roomId) return send(ws, { type: "error", code: "already-in-room" });
        const room = rooms.get(msg.roomId);
        if (!room) return send(ws, { type: "error", code: "not-found" });
        if (room.peers.length >= 2) return send(ws, { type: "error", code: "room-full" });
        room.peers.push(ws);
        roomId = msg.roomId;
        clearTimeout(initialActionTimer);
        send(room.peers[0], { type: "peer-joined" });
        return send(ws, { type: "joined" });
      }

      case "relay": {
        const room = roomId && rooms.get(roomId);
        if (!room || typeof msg.payload !== "string") return;
        const other = room.peers.find((p) => p !== ws);
        if (other) send(other, { type: "relay", payload: msg.payload });
        return;
      }

      case "destroy":
        if (roomId) leave(roomId, ws);
        roomId = null;
        return;

      default:
        return send(ws, { type: "error", code: "unknown" });
    }
  });

  ws.on("close", () => {
    clearInterval(ticker);
    if (roomId) leave(roomId, ws);
  });

  ws.on("error", (error) => {
    console.warn("WebSocket connection error:", error.message);
  });
});


server.listen(PORT, () => {
  console.log(`P2P transfer running on http://localhost:${PORT} (signaling at /ws)`);
});
