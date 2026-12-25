import { Router } from "express";
import { v4 as uuid } from "uuid";
import { createHmac } from "crypto";
import { requireAuth, AuthenticatedRequest } from "../middleware/auth";
import { env } from "../../../bootstrap/env";

export const matchmakingRouter = Router();

// ---------------------------------------------------------------------------
// Estado em memória
// ---------------------------------------------------------------------------
interface TicketRecord {
  ticketId: string;
  accountId: string;
  bucketId: string;
  region: string;
  playlist: string;
  createdAt: number;
}

const TICKETS = new Map<string, TicketRecord>();
const SESSIONS = new Map<string, Record<string, any>>();

// liga accountId -> último ticket/playlist, para o WS recuperar contexto
const LAST_CONTEXT = new Map<
  string,
  { ticketId: string; playlist: string; region: string }
>();


// ---------------------------------------------------------------------------
// Cleanup automático de estado em memória
// ---------------------------------------------------------------------------

// TTL para tickets (1 hora) e sessões (2 horas)
const TICKET_TTL = 3600_000; // 1 hora
const SESSION_TTL = 7200_000; // 2 horas
const WS_TICKET_BIND_TTL = 5 * 60_000;

/** Limpa tickets expirados */
const cleanupTickets = (): void => {
  const now = Date.now();
  let deletedCount = 0;
  
  for (const [id, ticket] of TICKETS.entries()) {
    if (now - ticket.createdAt > TICKET_TTL) {
      TICKETS.delete(id);
      deletedCount++;
    }
  }
  
  if (deletedCount > 0) {
    console.log(`[mm] cleanup: ${deletedCount} tickets expirados removidos | total=${TICKETS.size}`);
  }
};

/** Limpa sessões expiradas */
const cleanupSessions = (): void => {
  const now = Date.now();
  let deletedCount = 0;
  
  for (const [id, session] of SESSIONS.entries()) {
    const expiresAt = new Date(session.expiresAt || session.createdAt).getTime();
    if (now > expiresAt + SESSION_TTL) {
      SESSIONS.delete(id);
      deletedCount++;
    }
  }
  
  if (deletedCount > 0) {
    console.log(`[mm] cleanup: ${deletedCount} sessões expiradas removidas | total=${SESSIONS.size}`);
  }
};

// Inicia cleanup a cada 5 minutos
setInterval(() => {
  cleanupTickets();
  cleanupSessions();
}, 5 * 60 * 1000);


const signTicket = (ticketId: string, accountId: string): string => {
  const payload = Buffer.from(
    JSON.stringify({ tid: ticketId, sub: accountId, exp: Date.now() + 3600_000 })
  ).toString("base64url");
  const signature = createHmac("sha256", env.jwtSecret)
    .update(payload)
    .digest("base64url");
  return `${payload}.${signature}`;
};

/** Normaliza o nome da playlist para o formato interno do Unreal */
const normalizePlaylist = (p?: string): string => {
  if (!p) return "Playlist_DefaultSolo";
  const map: Record<string, string> = {
    playlist_defaultsolo: "Playlist_DefaultSolo",
    playlist_defaultduo: "Playlist_DefaultDuo",
    playlist_defaultsquad: "Playlist_DefaultSquad",
    "2": "Playlist_DefaultSolo",
    "10": "Playlist_DefaultDuo",
    "9": "Playlist_DefaultSquad",
  };
  return map[p] ?? p;
};

/** Associa um WebSocket ao ticket pendente mais antigo, sem reutilizar outra conta. */
export const consumePendingTicket = (
  accountId?: string
): TicketRecord | undefined => {
  const now = Date.now();
  let selectedId: string | undefined;
  let selectedTicket: TicketRecord | undefined;

  for (const [ticketId, ticket] of TICKETS.entries()) {
    if (now - ticket.createdAt > WS_TICKET_BIND_TTL) {
      TICKETS.delete(ticketId);
      continue;
    }
    if (accountId && ticket.accountId !== accountId) continue;
    if (!selectedTicket || ticket.createdAt < selectedTicket.createdAt) {
      selectedId = ticketId;
      selectedTicket = ticket;
    }
  }

  if (selectedId && selectedTicket) {
    TICKETS.delete(selectedId);
    LAST_CONTEXT.set(selectedTicket.accountId, {
      ticketId: selectedTicket.ticketId,
      playlist: selectedTicket.playlist,
      region: selectedTicket.region,
    });
  } else if (accountId) {
    LAST_CONTEXT.delete(accountId);
  }
  return selectedTicket;
};

// ---------------------------------------------------------------------------
// Exports usados pelo matchmaker.ts
// ---------------------------------------------------------------------------
export const registerTicket = (
  ticketId: string,
  ticket: Omit<TicketRecord, "ticketId">
): void => {
  TICKETS.set(ticketId, { ...ticket, ticketId });
};

export const registerSession = (session: Record<string, any>): void => {
  SESSIONS.set(session.id, session);
  console.log(`[mm] registerSession ${session.id} | total=${SESSIONS.size}`);
};

export const getLastContext = (accountId: string) => LAST_CONTEXT.get(accountId);


// Função para remover sessão manualmente
export const removeSession = (sessionId: string): boolean => {
  return SESSIONS.delete(sessionId);
};

// ---------------------------------------------------------------------------
// 1. Ticket de matchmaking — primeiro passo do fluxo no 6.31
// ---------------------------------------------------------------------------
matchmakingRouter.get(
  "/fortnite/api/game/v2/matchmakingservice/ticket/player/:accountId",
  requireAuth,
  (req: AuthenticatedRequest, res) => {
    const accountId = req.params.accountId;
    const bucketId = String(req.query.bucketId ?? "0:0:NAE:playlist_defaultsolo");

    // grava o build id — o /session/:id vai ler daqui
    res.cookie("currentbuildUniqueId", bucketId.split(":")[0]);

    const parts = bucketId.split(":");
    const region = parts[2] || "NAE";
    const bucketPlaylist = parts[3] || "playlist_defaultsolo";
    const playlist = normalizePlaylist(bucketPlaylist);

    const ticketId = uuid().replace(/-/g, "");
    registerTicket(ticketId, {
      accountId,
      bucketId,
      region,
      playlist,
      createdAt: Date.now(),
    });
    LAST_CONTEXT.set(accountId, { ticketId, playlist, region });

    // serviceUrl SEM caminho — o cliente monta o path sozinho
    const serviceUrl = `ws://${env.publicHost}:${env.publicPort}`;

    const payloadObj = {
      bucketId,
      region,
      playlist: bucketPlaylist,
      accountId,
      ticketId,
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    };

    console.log(
      `[mm] ticket ${ticketId} | ${playlist} | ${region} | ${serviceUrl}`
    );

    res.json({
      serviceUrl,
      ticketType: "mms-player",
      ticketId,
      payload: payloadObj,
      signature: signTicket(ticketId, accountId),
    });
  }
);

// ---------------------------------------------------------------------------
// 2. findPlayer — PRECISA vir antes de /session/:sessionId
// ---------------------------------------------------------------------------
matchmakingRouter.get(
  "/fortnite/api/matchmaking/session/findPlayer/:accountId",
  (req, _res, next) => {
    console.log(`[mm] entrou findPlayer | acc=${req.params.accountId}`);
    next();
  },
  requireAuth,
  (_req: AuthenticatedRequest, res) => {
    res.status(200).end();
  }
);

// ---------------------------------------------------------------------------
// 3. Consulta de sessão — o cliente pede logo após o "Play" do WebSocket
// ---------------------------------------------------------------------------
matchmakingRouter.get(
  "/fortnite/api/matchmaking/session/:sessionId",
  (req, res, next) => {
    // o 6.31 chama essa rota sem token em alguns builds
    if (!req.headers.authorization) {
      console.log("[mm] session sem auth — seguindo sem validar");
      (req as any).account = { accountId: "unknown", displayName: "Player" };
    }
    next();
  },
  (req, res, next) => {
    if ((req as any).account) return next();
    return requireAuth(req as any, res, next);
  },
  (req: AuthenticatedRequest, res) => {
    const session = SESSIONS.get(req.params.sessionId);

    if (!session) {
      return res.status(404).json({
        errorCode: "errors.com.epicgames.common.not_found",
        errorMessage: `Session ${req.params.sessionId} not found`,
        numericErrorCode: 1004,
        originatingService: "any",
        intent: "prod",
      });
    }

    const players = session.players;
    const playerCount = Array.isArray(players) ? players.length : 0;

    res.json({
      id: session.id,
      ownerId: session.ownerId,
      ownerName: session.ownerName,
      serverName: session.serverName,
      serverAddress: session.serverAddress,
      serverPort: session.serverPort,
      maxPublicPlayers: session.maxPublicPlayers,
      openPublicPlayers: session.openPublicPlayers,
      maxPrivatePlayers: session.maxPrivatePlayers,
      openPrivatePlayers: session.openPrivatePlayers,
      attributes: {
        REGION_s: session.region,
        GAMEMODE_s: "FORTATHENA",
        ALLOWBROADCASTING_b: true,
        SUBREGION_s: session.region,
        DCID_s: session.id,
        tenant_s: "Fortnite",
        MATCHMAKINGPOOL_s: "Any",
        STORMSHIELDDEFENSETYPE_i: 0,
        HOTFIXVERSION_i: 0,
        PLAYLISTNAME_s: normalizePlaylist(session.playlist),
        SESSIONKEY_s: session.sessionKey,
        TENANT_s: "Fortnite",
        BEACONPORT_i: 15009,
      },
      publicPlayers: [],
      privatePlayers: [],
      totalPlayers: playerCount,
      allowJoinInProgress: session.allowJoinInProgress,
      shouldAdvertise: session.shouldAdvertise,
      isDedicated: session.isDedicated,
      usesStats: false,
      allowInvites: false,
      usesPresence: false,
      allowJoinViaPresence: true,
      allowJoinViaPresenceFriendsOnly: false,
      buildUniqueId: req.cookies?.currentbuildUniqueId ?? "0",
      lastUpdated: session.createdAt ?? new Date().toISOString(),
      started: session.started,
    });
  }
);

// ---------------------------------------------------------------------------
// 4. Join na sessão — retorna 204 sem corpo (é o que o 6.31 espera)
// ---------------------------------------------------------------------------
matchmakingRouter.post(
  "/fortnite/api/matchmaking/session/:sessionId/join",
  requireAuth,
  (req: AuthenticatedRequest, res) => {
    const s = SESSIONS.get(req.params.sessionId);

    if (!s) {
      console.log(`[mm] join em sessão inexistente: ${req.params.sessionId}`);
      return res.status(404).json({
        errorCode: "errors.com.epicgames.common.not_found",
        errorMessage: `Session ${req.params.sessionId} not found`,
        numericErrorCode: 1004,
        originatingService: "any",
        intent: "prod",
      });
    }

    console.log(
      `[mm] join aceito | session=${req.params.sessionId} | ${s.serverAddress}:${s.serverPort}`
    );
    // 6.31 espera 204 sem corpo aqui
    res.status(204).end();
  }
);

matchmakingRouter.post(
  "/fortnite/api/matchmaking/session/:sessionId/players",
  requireAuth,
  (req: AuthenticatedRequest, res) => {
    const session = SESSIONS.get(req.params.sessionId);

    if (!session) {
      return res.status(404).json({
        errorCode: "errors.com.epicgames.common.not_found",
        errorMessage: `Session ${req.params.sessionId} not found`,
        numericErrorCode: 1004,
        originatingService: "any",
        intent: "prod",
      });
    }

    console.log(`[mm] players atualizado | session=${req.params.sessionId}`);
    res.status(204).end();
  }
);

// ---------------------------------------------------------------------------
// 5. Sessão por account + sessionId — pedida após o join
// ---------------------------------------------------------------------------
matchmakingRouter.get(
  "/fortnite/api/game/v2/matchmaking/account/:accountId/session/:sessionId",
  requireAuth,
  (req: AuthenticatedRequest, res) => {
    const s = SESSIONS.get(req.params.sessionId);

    if (!s) {
      console.log(
        `[mm] account/session NÃO encontrada: ${req.params.sessionId} | total=${SESSIONS.size}`
      );
      return res.status(404).json({
        errorCode: "errors.com.epicgames.common.not_found",
        errorMessage: "Match session assignment not found",
        numericErrorCode: 1004,
        originatingService: "any",
        intent: "prod",
      });
    }

    console.log(`[mm] account/session entregue: ${req.params.sessionId}`);

    res.json({
      accountId: req.params.accountId,
      sessionId: req.params.sessionId,
      key: "AOJEv8uTFmUh7XM2328kq9rlAzeQ5xzWzPIiyKn2s7s=",
      region: s.region,
      playlist: normalizePlaylist(s.playlist),
      serverAddress: s.serverAddress,
      serverPort: s.serverPort,
    });
  }
);

// ---------------------------------------------------------------------------
// 6. Chave de criptografia da sessão
// ---------------------------------------------------------------------------
matchmakingRouter.get(
  "/fortnite/api/game/v2/matchmaking/account/:accountId/session/:sessionId/encryption",
  requireAuth,
  (req: AuthenticatedRequest, res) => {
    console.log(`[mm] encryption pedida: ${req.params.sessionId}`);
    res.json({
      key: "AOJEv8uTFmUh7XM2328kq9rlAzeQ5xzWzPIiyKn2s7s=",
      version: 0,
    });
  }
);

// --- ciclo de vida da sessao: heartbeat, update e delete ---
// O cliente 4.2 chama estas rotas enquanto est`a no lobby da partida e ao sai-la.
const sessionPayload = (session: Record<string, any>) => ({
  id: session.id,
  ownerId: session.ownerId,
  ownerName: session.ownerName,
  serverName: session.serverName,
  serverAddress: session.serverAddress,
  serverPort: session.serverPort,
  maxPublicPlayers: session.maxPublicPlayers,
  openPublicPlayers: session.openPublicPlayers,
  maxPrivatePlayers: session.maxPrivatePlayers,
  openPrivatePlayers: session.openPrivatePlayers,
  attributes: {
    REGION_s: session.region,
    GAMEMODE_s: "FORTATHENA",
    ALLOWBROADCASTING_b: true,
    SUBREGION_s: session.region,
    DCID_s: session.id,
    tenant_s: "Fortnite",
    MATCHMAKINGPOOL_s: "Any",
    STORMSHIELDDEFENSETYPE_i: 0,
    HOTFIXVERSION_i: 0,
    PLAYLISTNAME_s: normalizePlaylist(session.playlist),
    SESSIONKEY_s: session.sessionKey,
    TENANT_s: "Fortnite",
    BEACONPORT_i: 15009,
  },
  publicPlayers: [],
  privatePlayers: [],
  totalPlayers: Array.isArray(session.players) ? session.players.length : 0,
  allowJoinInProgress: session.allowJoinInProgress,
  shouldAdvertise: session.shouldAdvertise,
  isDedicated: session.isDedicated,
  usesStats: false,
  allowInvites: false,
  usesPresence: false,
  allowJoinViaPresence: true,
  allowJoinViaPresenceFriendsOnly: false,
  buildUniqueId: "0",
  lastUpdated: session.createdAt ?? new Date().toISOString(),
  started: session.started,
});

matchmakingRouter.post(
  "/fortnite/api/matchmaking/session/:sessionId/heartbeat",
  (req, res) => {
    const session = SESSIONS.get(req.params.sessionId);
    if (!session) return res.status(204).end();
    res.json(sessionPayload(session));
  }
);

matchmakingRouter.post(
  "/fortnite/api/matchmaking/session/:sessionId",
  (req, res) => {
    const session = SESSIONS.get(req.params.sessionId);
    if (!session) return res.status(204).end();
    res.json(sessionPayload(session));
  }
);

matchmakingRouter.delete(
  "/fortnite/api/matchmaking/session/:sessionId",
  (req, res) => {
    SESSIONS.delete(req.params.sessionId);
    res.status(204).end();
  }
);

matchmakingRouter.delete(
  "/fortnite/api/matchmaking/session/:sessionId/players/:accountId",
  (_req, res) => {
    res.status(204).end();
  }
);
