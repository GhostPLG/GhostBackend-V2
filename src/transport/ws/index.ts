import http from "http";
import { WebSocketServer, WebSocket } from "ws";
import jwt from "jsonwebtoken";
import { handleMatchmaker, handleServerMatchmaker } from "./matchmaker";
import {
  consumePendingTicket,
  getLastContext,
  getTicket,
} from "../http/routes/matchmaking";
import { env } from "../../bootstrap/env";
import { handleXmppConnection } from "./xmpp";

const parseQuery = (rawUrl?: string): URLSearchParams => {
  if (!rawUrl) return new URLSearchParams();
  const qIndex = rawUrl.indexOf("?");
  if (qIndex === -1) return new URLSearchParams();
  return new URLSearchParams(rawUrl.slice(qIndex + 1));
};

const activeConnections = new Set<WebSocket>();

const validateWebSocketToken = (
  token: string | null
): { accountId: string; displayName: string } | null => {
  if (!token) return null;
  try {
    const cleanToken = token.replace(/^eg1~/i, "");
    const payload = jwt.verify(cleanToken, env.jwtSecret) as { sub: string; dn: string };
    if (!payload.sub) return null;
    return { accountId: payload.sub, displayName: payload.dn || payload.sub };
  } catch (err) {
    console.log(`[ws] token inválido: ${err}`);
    return null;
  }
};

const extractTokenFromRequest = (
  req: http.IncomingMessage,
  params: URLSearchParams
): string | null => {
  const tokenParam =
    params.get("token") || params.get("access_token") || params.get("bearer");
  if (tokenParam) return tokenParam;

  const authHeader = req.headers.authorization;
  if (authHeader && !authHeader.startsWith("Epic-Signed ")) {
    const match = /^Bearer\s+(.+)$/i.exec(authHeader);
    if (match) return match[1];
  }

  const cookies = req.headers.cookie;
  if (cookies) {
    const match = /(?:^|;\s*)access_token=([^;]+)/.exec(cookies);
    if (match) return match[1];
  }
  return null;
};

/**
 * Header do jogo: "Epic-Signed <ticketType> <payloadBase64Url> <signature>".
 * O payload é base64url de JSON; também tolera payloadB64.sig ou espaços extras.
 */
const parseEpicSigned = (
  header?: string
): { kind: string; payload: Record<string, any>; payloadB64: string } | null => {
  if (!header || !header.startsWith("Epic-Signed ")) return null;
  const parts = header.trim().split(/\s+/).filter(Boolean);
  const kind = parts[1];
  let payloadB64 = parts[2];
  if (!kind || !payloadB64) return null;
  // algumas builds colam a assinatura no payload com '.'
  if (payloadB64.includes(".")) payloadB64 = payloadB64.split(".")[0];
  try {
    const json = Buffer.from(payloadB64, "base64url").toString("utf8");
    const end = json.indexOf("}");
    const trimmed = end >= 0 ? json.slice(0, end + 1) : json;
    return { kind, payload: JSON.parse(trimmed), payloadB64 };
  } catch (err) {
    console.log(`[ws] Epic-Signed payload inválido (${kind}): ${err}`);
    return null;
  }
};

const cleanupClosedConnections = (): void => {
  let deleted = 0;
  for (const ws of activeConnections) {
    if (ws.readyState === WebSocket.CLOSED || ws.readyState === WebSocket.CLOSING) {
      activeConnections.delete(ws);
      deleted++;
    }
  }
  if (deleted > 0) {
    console.log(`[ws] cleanup: ${deleted} conexões fechadas removidas | total=${activeConnections.size}`);
  }
};

setInterval(cleanupClosedConnections, 60_000);

export const attachWebSocket = (server: http.Server): void => {
  const wss = new WebSocketServer({
    server,
    handleProtocols: (protocols) => {
      const list = Array.from(protocols);
      console.log("[ws] protocolos pedidos:", list);
      return list.includes("xmpp") ? "xmpp" : list[0] ?? false;
    },
    verifyClient: (info, done) => {
      console.log(
        "[ws] upgrade | url:",
        info.req.url,
        "| auth:",
        String(info.req.headers.authorization ?? "").slice(0, 60)
      );

      const signed = parseEpicSigned(info.req.headers.authorization);
      if (signed) {
        (info.req as any).epicSigned = signed;
        return done(true);
      }

      const params = parseQuery(info.req.url);
      const token = extractTokenFromRequest(info.req, params);
      if (token) {
        const auth = validateWebSocketToken(token);
        if (auth) {
          console.log(`[ws] token válido para account: ${auth.accountId}`);
          (info.req as any).wsAuth = auth;
          return done(true);
        }
      }

      console.log("[ws] conexão SEM token JWT - usando fallback");
      done(true);
    },
  });

  wss.on("connection", (ws: WebSocket, req) => {
    const protocol = req.headers["sec-websocket-protocol"];
    console.log("[ws] conexão | protocol:", protocol, "| url:", req.url);

    const signed =
      ((req as any).epicSigned as
        | { kind: string; payload: Record<string, any>; payloadB64: string }
        | undefined) ?? parseEpicSigned(req.headers.authorization);

    const params = parseQuery(req.url);
    const token = extractTokenFromRequest(req, params);
    const wsAuth = token ? validateWebSocketToken(token) : null;
    if (wsAuth) {
      console.log(`[ws] token válido para account: ${wsAuth.accountId}`);
      (req as any).wsAuth = wsAuth;
    } else if (token) {
      console.log("[ws] token presente porém inválido — usando fallback");
    }

    if (protocol === "xmpp") {
      handleXmppConnection(ws, wsAuth?.accountId);
      activeConnections.delete(ws);
      return;
    }

    activeConnections.add(ws);

    // 1) Servidor dedicado (ticket mms-session)
    if (signed && signed.kind === "mms-session") {
      const p = signed.payload ?? {};
      const tid = String(p.tid ?? p.ticketId ?? "");
      const stored = getTicket(tid);
      const sessionId = String(
        p.sessionId ?? p.session_id ?? stored?.sessionId ?? ""
      );
      const accountId = String(p.accountId ?? p.sub ?? stored?.accountId ?? "server");
      const bucketIds = String(p.bucketIds ?? p.bucketId ?? stored?.bucketId ?? "");
      const region = String(
        p.region ?? stored?.region ?? bucketIds.split(":")[2] ?? "NAE"
      );
      const playlist = String(
        p.playlist ?? stored?.playlist ?? "Playlist_DefaultSolo"
      );
      const maxPlayers = Number(p.maxPlayers ?? stored?.maxPlayers ?? 100);
      console.log(
        `[ws] conexão de SERVIDOR | session=${sessionId} | ${playlist} | ${region}`
      );
      if (!sessionId) {
        console.log("[ws] ticket de sessão sem sessionId — fechando");
        ws.close(1008);
        return;
      }
      handleServerMatchmaker(ws, sessionId, accountId, playlist, region, maxPlayers);
      ws.on("close", () => activeConnections.delete(ws));
      return;
    }

    // 2) Jogador (ticket mms-player ou fallback)
    let accountId: string | undefined = wsAuth?.accountId;
    let playlist = "playlist_defaultsolo";
    let region = "NAE";

    if (signed && signed.kind === "mms-player") {
      const p = signed.payload ?? {};
      const tid = String(p.tid ?? p.ticketId ?? "");
      const stored = getTicket(tid);
      accountId =
        accountId ??
        (p.accountId ? String(p.accountId) : undefined) ??
        stored?.accountId;
      const bucket = String(p.bucketId ?? stored?.bucketId ?? "");
      const bucketParts = bucket.split(":");
      region = String(p.region ?? stored?.region ?? bucketParts[2] ?? region);
      playlist = String(
        p.playlist ?? stored?.playlist ?? bucketParts[3] ?? playlist
      );
      console.log(
        `[ws] ticket mms-player | account=${accountId} | ${playlist} | ${region}`
      );
    }

    if (!accountId) {
      accountId =
        params.get("accountId") ??
        params.get("playerId") ??
        params.get("account_id") ??
        undefined;
    }

    const pendingTicket = consumePendingTicket(accountId);
    if (!accountId && pendingTicket) {
      accountId = pendingTicket.accountId;
    }

    const ctx = accountId ? getLastContext(accountId) : undefined;
    if (pendingTicket) {
      playlist = pendingTicket.playlist;
      region = pendingTicket.region;
    } else if (ctx) {
      playlist = ctx.playlist;
      region = ctx.region;
    }

    if (!accountId) {
      console.log("[ws] nenhuma identidade/ticket pendente — usando account=unknown");
    }

    ws.on("close", () => {
      activeConnections.delete(ws);
      console.log(`[ws] conexão fechada | account=${accountId} | total=${activeConnections.size}`);
    });

    ws.on("error", (err) => {
      console.log(`[ws] error | account=${accountId} | error=${(err as Error).message}`);
      activeConnections.delete(ws);
    });

    handleMatchmaker(ws, accountId ?? "unknown", playlist, region);
  });

  console.log("[ws] servidor WebSocket anexado");
  console.log("[ws] autenticação JWT opcional habilitada");
  console.log(`[ws] conexões ativas serão trackeadas (cleanup a cada 60s)`);
};

export const getActiveConnectionCount = (): number => activeConnections.size;
