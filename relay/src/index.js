import { DurableObject } from "cloudflare:workers";

const ALLOWED_EXACT_ORIGINS = new Set([
  "https://thatboi-427.github.io",
  "https://grid-chase-obsidian.pages.dev",
  "http://localhost",
  "http://127.0.0.1"
]);

function isAllowedOrigin(origin) {
  if (!origin) return false;
  if (ALLOWED_EXACT_ORIGINS.has(origin)) return true;
  try {
    const u = new URL(origin);
    if ((u.hostname === "localhost" || u.hostname === "127.0.0.1") && (u.protocol === "http:" || u.protocol === "https:")) {
      return true;
    }
    if (u.protocol === "https:" && u.hostname.endsWith(".grid-chase-obsidian.pages.dev")) {
      return true;
    }
  } catch (_) {}
  return false;
}

function corsHeaders(origin) {
  const allow = isAllowedOrigin(origin) ? origin : "https://thatboi-427.github.io";
  return {
    "Access-Control-Allow-Origin": allow,
    "Access-Control-Allow-Methods": "GET, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Vary": "Origin"
  };
}

const MAX_MESSAGE_BYTES = 2048;
const MAX_GUESTS_PER_ROOM = 4;
const MAX_HOST_MPS = 45;
const MAX_GUEST_MPS = 22;

export class GameRoom extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.rateMap = new Map();
  }

  #checkRate(ws, role) {
    const now = Date.now();
    const limit = role === "host" ? MAX_HOST_MPS : MAX_GUEST_MPS;
    let rec = this.rateMap.get(ws);
    if (!rec || now - rec.win >= 1000) {
      rec = { win: now, count: 1 };
      this.rateMap.set(ws, rec);
      return true;
    }
    rec.count += 1;
    return rec.count <= limit;
  }

  async fetch(request) {
    const url = new URL(request.url);
    const origin = request.headers.get("Origin") || "";
    const headers = corsHeaders(origin);

    if (request.headers.get("Upgrade") !== "websocket") {
      return new Response("Expected WebSocket upgrade", { status: 426, headers });
    }

    if (!isAllowedOrigin(origin)) {
      return new Response("Forbidden origin", { status: 403, headers });
    }

    const role = url.searchParams.get("role") === "host" ? "host" : "guest";
    const room = (url.searchParams.get("room") || "ROOM").toUpperCase();
    const hostToken = (url.searchParams.get("token") || "").slice(0, 64);

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);

    if (role === "host") {
      if (!hostToken || hostToken.length < 8) {
        this.ctx.acceptWebSocket(server, ["rejected"]);
        server.serializeAttachment({ role: "rejected" });
        server.send(JSON.stringify({ t: "relay_error", code: "invalid_token", msg: "Missing host session token." }));
        server.close(1008, "Invalid token");
        return new Response(null, { status: 101, webSocket: client });
      }

      const existingHosts = this.ctx.getWebSockets("host");
      for (const oldHost of existingHosts) {
        const oldMeta = oldHost.deserializeAttachment();
        if (oldMeta && oldMeta.hostToken && oldMeta.hostToken !== hostToken) {
          this.ctx.acceptWebSocket(server, ["rejected"]);
          server.serializeAttachment({ role: "rejected" });
          server.send(JSON.stringify({
            t: "relay_error",
            code: "room_taken",
            msg: `Room ${room} is already hosted by another player.`
          }));
          server.close(1008, "Room already taken");
          return new Response(null, { status: 101, webSocket: client });
        }
      }

      // Same hostToken reconnecting (e.g. mobile tab resume): cleanly replace stale host socket
      for (const oldHost of existingHosts) {
        try {
          oldHost.serializeAttachment({ role: "replaced" });
          oldHost.close(1000, "Host reconnected");
        } catch (_) {}
      }

      this.ctx.acceptWebSocket(server, ["host"]);
      server.serializeAttachment({ role: "host", peerId: "host", room, hostToken });
      server.send(JSON.stringify({ t: "relay_ready", role: "host", peerId: "host", room }));

      for (const g of this.ctx.getWebSockets("guest")) {
        const meta = g.deserializeAttachment();
        if (meta && meta.peerId) {
          try { server.send(JSON.stringify({ t: "peer_join", peerId: meta.peerId })); } catch (_) {}
        }
      }
      return new Response(null, { status: 101, webSocket: client });
    }

    // Guest connection requires an active host in the room
    const hosts = this.ctx.getWebSockets("host");
    if (hosts.length === 0) {
      this.ctx.acceptWebSocket(server, ["rejected"]);
      server.serializeAttachment({ role: "rejected" });
      server.send(JSON.stringify({
        t: "relay_error",
        code: "no_host",
        msg: `Room ${room} not found (Host has not created this room or disconnected).`
      }));
      server.close(1000, "No host");
      return new Response(null, { status: 101, webSocket: client });
    }

    const guests = this.ctx.getWebSockets("guest");
    if (guests.length >= MAX_GUESTS_PER_ROOM) {
      this.ctx.acceptWebSocket(server, ["rejected"]);
      server.serializeAttachment({ role: "rejected" });
      server.send(JSON.stringify({
        t: "relay_error",
        code: "full",
        msg: "Room is full."
      }));
      server.close(1000, "Room full");
      return new Response(null, { status: 101, webSocket: client });
    }

    const peerId = "g-" + crypto.randomUUID().slice(0, 8);
    this.ctx.acceptWebSocket(server, ["guest", peerId]);
    server.serializeAttachment({ role: "guest", peerId, room });

    server.send(JSON.stringify({ t: "relay_ready", role: "guest", peerId, room }));
    for (const hostWs of hosts) {
      try { hostWs.send(JSON.stringify({ t: "peer_join", peerId })); } catch (_) {}
    }

    return new Response(null, { status: 101, webSocket: client });
  }

  webSocketMessage(ws, message) {
    const meta = ws.deserializeAttachment();
    if (!meta || meta.role === "rejected" || meta.role === "replaced") return;

    if (typeof message !== "string" || message.length > MAX_MESSAGE_BYTES) {
      try {
        ws.send(JSON.stringify({ t: "relay_error", code: "oversize", msg: "Message exceeded size limit." }));
        ws.close(1009, "Message too big");
      } catch (_) {}
      return;
    }

    if (!this.#checkRate(ws, meta.role)) {
      try {
        ws.send(JSON.stringify({ t: "relay_error", code: "rate_limited", msg: "Disconnected: message rate limit exceeded." }));
        ws.close(1008, "Rate limit exceeded");
      } catch (_) {}
      return;
    }

    let env;
    try {
      env = JSON.parse(message);
    } catch (_) {
      return;
    }
    if (!env || typeof env !== "object") return;

    if (meta.role === "host") {
      if (env.t === "kick" && typeof env.to === "string" && env.to.startsWith("g-")) {
        for (const target of this.ctx.getWebSockets(env.to)) {
          try { target.close(1000, "Kicked by host"); } catch (_) {}
        }
        return;
      }
      if (env.to === "*") {
        const out = JSON.stringify({ t: "peer_msg", from: "host", data: env.data });
        for (const guestWs of this.ctx.getWebSockets("guest")) {
          try { guestWs.send(out); } catch (_) {}
        }
        return;
      }
      if (typeof env.to === "string" && env.to.startsWith("g-")) {
        const out = JSON.stringify({ t: "peer_msg", from: "host", data: env.data });
        for (const target of this.ctx.getWebSockets(env.to)) {
          try { target.send(out); } catch (_) {}
        }
      }
    } else if (meta.role === "guest") {
      const out = JSON.stringify({ t: "peer_msg", from: meta.peerId, data: env.data });
      for (const hostWs of this.ctx.getWebSockets("host")) {
        try { hostWs.send(out); } catch (_) {}
      }
    }
  }

  webSocketClose(ws) {
    this.#handleDisconnect(ws);
  }

  webSocketError(ws) {
    this.#handleDisconnect(ws);
  }

  #handleDisconnect(ws) {
    this.rateMap.delete(ws);
    const meta = ws.deserializeAttachment();
    if (!meta || meta.role === "rejected" || meta.role === "replaced") return;

    if (meta.role === "guest") {
      for (const hostWs of this.ctx.getWebSockets("host")) {
        try { hostWs.send(JSON.stringify({ t: "peer_leave", peerId: meta.peerId })); } catch (_) {}
      }
    } else if (meta.role === "host") {
      for (const guestWs of this.ctx.getWebSockets("guest")) {
        try {
          guestWs.send(JSON.stringify({ t: "host_left" }));
          guestWs.close(1000, "Host disconnected");
        } catch (_) {}
      }
    }
  }
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get("Origin") || "";
    const headers = corsHeaders(origin);

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers });
    }

    const url = new URL(request.url);
    if (url.pathname === "/" || url.pathname === "/health") {
      return new Response(
        JSON.stringify({ ok: true, service: "grid-chase-obsidian-relay", transport: "websocket" }),
        { status: 200, headers: { "Content-Type": "application/json", ...headers } }
      );
    }

    const match = url.pathname.match(/^\/room\/([A-Za-z0-9]{3,10})$/);
    if (!match) {
      return new Response("Not found. Connect via /room/<CODE>?role=host|guest", {
        status: 404,
        headers
      });
    }

    const roomCode = match[1].toUpperCase();
    const id = env.GAME_ROOMS.idFromName(roomCode);
    const stub = env.GAME_ROOMS.get(id);

    const forwardUrl = new URL(request.url);
    forwardUrl.searchParams.set("room", roomCode);
    return stub.fetch(new Request(forwardUrl.toString(), request));
  }
};
