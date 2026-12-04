import http from "http";
import { WebSocketServer, WebSocket } from "ws";
import jwt from "jsonwebtoken";
import { handleMatchmaker } from "./matchmaker";
import {
  consumePendingTicket,
  getLastContext,
} from "../http/routes/matchmaking";
import { env } from "../../bootstrap/env";
import { handleXmppConnection } from "./xmpp";

/** Extrai query params de um req.url possivelmente malformado como "//" */
const parseQuery = (rawUrl?: string): URLSearchParams => {
  if (!rawUrl) return new URLSearchParams();
  const qIndex = rawUrl.indexOf("?");
  if (qIndex === -1) return new URLSearchParams();
  return new URLSearchParams(rawUrl.slice(qIndex + 1));
};

// Tracking de conexões ativas para cleanup
const activeConnections = new Set<WebSocket>();

/** Valida token JWT do WebSocket */
const validateWebSocketToken = (token: string | null): { accountId: string; displayName: string } | null => {
  if (!token) return null;
  
  try {
    const cleanToken = token.replace(/^eg1~/i, "");
    const payload = jwt.verify(cleanToken, env.jwtSecret) as { sub: string; dn: string };
    
    if (!payload.sub) return null;
    
    return {
      accountId: payload.sub,
      displayName: payload.dn || payload.sub,
    };
  } catch (err) {
    console.log(`[ws] token inválido: ${err}`);
    return null;
  }
};

/** Extrai token do query param ou header */
const extractTokenFromRequest = (req: http.IncomingMessage, params: URLSearchParams): string | null => {
  const tokenParam = params.get("token") || params.get("access_token") || params.get("bearer");
  if (tokenParam) return tokenParam;
  
  const authHeader = req.headers.authorization;
  if (authHeader) {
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

/** Limpa conexões fechadas do tracking */
const cleanupClosedConnections = (): void => {
  let deletedCount = 0;
  for (const ws of activeConnections) {
    if (ws.readyState === WebSocket.CLOSED || ws.readyState === WebSocket.CLOSING) {
      activeConnections.delete(ws);
      deletedCount++;
    }
  }
  if (deletedCount > 0) {
    console.log(`[ws] cleanup: ${deletedCount} conexões fechadas removidas | total=${activeConnections.size}`);
  }
};

// Cleanup a cada minuto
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
        "[ws] upgrade | url:", info.req.url,
        "| headers:", JSON.stringify(info.req.headers["sec-websocket-protocol"] ?? null)
      );
      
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

    // Token JWT (se presente) resolve a identidade antes de decidir o handler,
    // porque o XMPP também precisa do accountId para o jid.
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
      // Stub XMPP para presença/party. Fechar a conexão faz o cliente 6.31
      // disparar ForceLogout ao sair da partida ("unexpectedly disconnected").
      handleXmppConnection(ws, wsAuth?.accountId);
      activeConnections.delete(ws); // o xmpp mantém o próprio registro
      return;
    }

    activeConnections.add(ws);

    let accountId: string | undefined;
    let playlist = "playlist_defaultsolo";
    let region = "NAE";
    
    if (wsAuth) {
      accountId = wsAuth.accountId;
      console.log(`[ws] autenticado via JWT: ${accountId}`);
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
      console.log(`[ws] erro | account=${accountId} | error=${(err as Error).message}`);
      activeConnections.delete(ws);
    });

    handleMatchmaker(
      ws,
      accountId ?? "unknown",
      playlist,
      region
    );
  });

  console.log("[ws] servidor WebSocket anexado");
  console.log("[ws] autenticação JWT opcional habilitada");
  console.log(`[ws] conexões ativas serão trackeadas (cleanup a cada 60s)`);
};

export const getActiveConnectionCount = (): number => activeConnections.size;
