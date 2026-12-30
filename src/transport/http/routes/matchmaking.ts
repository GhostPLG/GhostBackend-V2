import { Router } from "express";
import { v4 as uuid } from "uuid";
import { createHmac } from "crypto";
import type { WebSocket } from "ws";
import { requireAuth, AuthenticatedRequest } from "../middleware/auth";
import { env } from "../../../bootstrap/env";

export const matchmakingRouter = Router();

export interface TicketRecord {
  ticketId: string;
  kind: "player" | "session";
  accountId: string;
  bucketId: string;
  region: string;
  playlist: string;
  sessionId?: string;
  maxPlayers?: number;
  createdAt: number;
}

const TICKETS = new Map<string, TicketRecord>();
const SESSIONS = new Map<string, Record<string, any>>();
const LAST_CONTEXT = new Map<
  string,
  { ticketId: string; playlist: string; region: string }
>();

export interface RegisteredServer {
  sessionId: string;
  accountId: string;
  ws: WebSocket;
  playlist: string;
  region: string;
  maxPlayers: number;
  address: string;
  port: number;
}

const SERVERS = new Map<string, RegisteredServer>();

interface PendingAssignment {
  matchId: string;
  resolve: (ok: boolean) => void;
}

const PENDING = new Map<string, PendingAssignment>();

const TICKET_TTL = 3600_000;
const SESSION_TTL = 7200_000;
const WS_TICKET_BIND_TTL = 5 * 60_000;

// Player bots do CoreV2 (CoreAthenaBotManager): quantidade, nivel e chance de briga bot vs bot.
// Atencao: o serverside aplica cap em 100 (capacidade da partida - jogadores conectados),
// entao com 100 pedidos e 1 jogador entram 99 bots.
const BOT_COUNT = Number(process.env.CORE_BOT_COUNT ?? 100);
const BOT_LEVEL = Number(process.env.CORE_BOT_LEVEL ?? 8);
const BOT_FIGHT_CHANCE = Number(process.env.CORE_BOT_FIGHTS ?? 90);
const BOT_HEALTH = Number(process.env.CORE_BOT_HEALTH ?? 100);
const BOT_SHIELD = Number(process.env.CORE_BOT_SHIELD ?? 0);
const BOT_QUESTS = (process.env.CORE_BOT_QUESTS ?? "true") === "true";

const cleanupTickets = (): void => {
  const now = Date.now();
  for (const [id, ticket] of TICKETS.entries()) {
    if (now - ticket.createdAt > TICKET_TTL) TICKETS.delete(id);
  }
};

const cleanupSessions = (): void => {
  const now = Date.now();
  for (const [id, session] of SESSIONS.entries()) {
    const expiresAt = new Date(session.expiresAt || session.createdAt || now).getTime();
    if (now > expiresAt + SESSION_TTL) SESSIONS.delete(id);
  }
};

setInterval(() => {
  cleanupTickets();
  cleanupSessions();
}, 5 * 60 * 1000);

/** Assina o payload base64url do ticket (HMAC-SHA256), como o jogo espera */
const signPayload = (payloadB64: string): string =>
  createHmac("sha256", env.jwtSecret).update(payloadB64).digest("base64url");

export const normalizePlaylist = (p?: string): string => {
  if (!p) return "Playlist_DefaultSolo";
  const map: Record<string, string> = {
    playlist_defaultsolo: "Playlist_DefaultSolo",
    playlist_defaultduo: "Playlist_DefaultDuo",
    playlist_defaultsquad: "Playlist_DefaultSquad",
    "2": "Playlist_DefaultSolo",
    "10": "Playlist_DefaultDuo",
    "9": "Playlist_DefaultSquad",
  };
  return map[p.toLowerCase()] ?? p;
};

// ---------------------------------------------------------------------------------------
// Uma GS por modo, cada uma em sua porta:
//   GAME_SERVERS=7777:Playlist_DefaultSolo,7778:Playlist_DefaultDuo,7779:Playlist_DefaultSquad
// A porta identifica o modo, e o modo identifica a porta: o jogador so cai na GS do
// playlist que ele pediu. Sem GAME_SERVERS tudo cai no env (GS unica, como antes).
// ---------------------------------------------------------------------------------------
export interface GameServerEntry {
  port: number;
  playlist: string;
  address: string;
}

const parseGameServers = (): GameServerEntry[] => {
  const raw = (process.env.GAME_SERVERS ?? "").trim();
  if (!raw) return [];
  const entries: GameServerEntry[] = [];
  for (const part of raw.split(",")) {
    const [portText, playlistText] = part.split(":").map((s) => (s ?? "").trim());
    const port = Number(portText);
    if (!Number.isFinite(port) || port <= 0) continue;
    entries.push({ port, playlist: normalizePlaylist(playlistText || undefined), address: env.gameServerIp });
  }
  return entries;
};

const GAME_SERVERS: GameServerEntry[] = parseGameServers();

/** Playlist dona daquela porta, ou null quando a porta nao esta no mapa. */
export const playlistForServerPort = (port: number): string | null => {
  const found = GAME_SERVERS.find((s) => s.port === port);
  return found ? found.playlist : null;
};

/** GS do modo: a que esta no mapa para esse playlist, senao a do env. */
export const gameServerForPlaylist = (playlist?: string): GameServerEntry => {
  const wanted = normalizePlaylist(playlist);
  const found = GAME_SERVERS.find((s) => s.playlist.toLowerCase() === wanted.toLowerCase());
  return found ?? { port: env.gameServerPort, playlist: wanted, address: env.gameServerIp };
};

export const regionsOverlap = (a: string, b: string): boolean => {
  const x = String(a || "").toUpperCase();
  const y = String(b || "").toUpperCase();
  if (!x || !y) return true;
  if (x === y) return true;
  const group = ["NA", "NAE", "NAW"];
  if (group.includes(x) && group.includes(y)) return true;
  return x === "ANY" || y === "ANY";
};

export const consumePendingTicket = (accountId?: string): TicketRecord | undefined => {
  const now = Date.now();
  let selectedId: string | undefined;
  let selected: TicketRecord | undefined;

  for (const [id, ticket] of TICKETS.entries()) {
    if (ticket.kind !== "player") continue;
    if (now - ticket.createdAt > WS_TICKET_BIND_TTL) {
      TICKETS.delete(id);
      continue;
    }
    if (accountId && ticket.accountId !== accountId) continue;
    if (!selected || ticket.createdAt < selected.createdAt) {
      selectedId = id;
      selected = ticket;
    }
  }

  if (selectedId && selected) {
    TICKETS.delete(selectedId);
    LAST_CONTEXT.set(selected.accountId, {
      ticketId: selected.ticketId,
      playlist: selected.playlist,
      region: selected.region,
    });
  } else if (accountId) {
    LAST_CONTEXT.delete(accountId);
  }
  return selected;
};

export const registerTicket = (
  ticketId: string,
  ticket: Omit<TicketRecord, "ticketId">
): void => {
  TICKETS.set(ticketId, { ...ticket, ticketId });
};

export const getTicket = (ticketId?: string): TicketRecord | undefined =>
  ticketId ? TICKETS.get(ticketId) : undefined;

export const registerSession = (session: Record<string, any>): void => {
  // A GS do modo sai do playlist: vale para a sessao criada pela rota e para a do
  // fallback do matchmaker (que monta a sessao com os valores do env).
  const server = gameServerForPlaylist(session.playlist);
  session.serverAddress = server.address;
  session.serverPort = server.port;
  SESSIONS.set(session.id, session);
};

export const getSession = (sessionId: string): Record<string, any> | undefined =>
  SESSIONS.get(sessionId);

export const getLastContext = (accountId: string) => LAST_CONTEXT.get(accountId);

export const removeSession = (sessionId: string): boolean => SESSIONS.delete(sessionId);

export const registerServer = (
  sessionId: string,
  accountId: string,
  ws: WebSocket,
  ticket: TicketRecord
): RegisteredServer | undefined => {
  const session = SESSIONS.get(sessionId);
  if (!session) return undefined;
  const server: RegisteredServer = {
    sessionId,
    accountId,
    ws,
    playlist: normalizePlaylist(ticket.playlist || session.playlist),
    region: String(ticket.region || session.region || "NAE").toUpperCase(),
    maxPlayers: ticket.maxPlayers ?? session.maxPublicPlayers ?? 100,
    address: session.serverAddress ?? env.gameServerIp,
    port: session.serverPort ?? env.gameServerPort,
  };
  SERVERS.set(sessionId, server);
  return server;
};

export const unregisterServer = (sessionId: string): void => {
  SERVERS.delete(sessionId);
};

export const findRegisteredServer = (
  playlist: string,
  region: string
): RegisteredServer | undefined => {
  const wanted = normalizePlaylist(playlist);
  for (const server of SERVERS.values()) {
    if (server.ws.readyState !== 1) continue;
    if (server.playlist.toLowerCase() !== wanted.toLowerCase()) continue;
    if (!regionsOverlap(server.region, region)) continue;
    return server;
  }
  return undefined;
};

export const awaitAssignResult = (
  sessionId: string,
  matchId: string,
  timeoutMs = 5000
): Promise<boolean> =>
  new Promise((resolve) => {
    PENDING.set(sessionId, { matchId, resolve });
    setTimeout(() => {
      const pending = PENDING.get(sessionId);
      if (pending && pending.matchId === matchId) {
        PENDING.delete(sessionId);
        resolve(false);
      }
    }, timeoutMs).unref?.();
  });

export const settleAssignResult = (
  sessionId: string,
  matchId: string,
  result: string
): void => {
  const pending = PENDING.get(sessionId);
  if (pending && pending.matchId === matchId) {
    PENDING.delete(sessionId);
    pending.resolve(result === "ready");
  }
};

export const assignmentBucket = (bucketId: string): string =>
  `Fortnite:Fortnite:${bucketId}`;

matchmakingRouter.get(
  "/fortnite/api/game/v2/matchmakingservice/ticket/player/:accountId",
  requireAuth,
  (req: AuthenticatedRequest, res) => {
    const accountId = req.params.accountId;
    const bucketId = String(req.query.bucketId ?? "0:0:NAE:playlist_defaultsolo");

    res.cookie("currentbuildUniqueId", bucketId.split(":")[0]);

    const parts = bucketId.split(":");
    const region = parts[2] || "NAE";
    const bucketPlaylist = parts[3] || "playlist_defaultsolo";
    const playlist = normalizePlaylist(bucketPlaylist);

    const ticketId = uuid().replace(/-/g, "");
    registerTicket(ticketId, {
      kind: "player",
      accountId,
      bucketId,
      region,
      playlist,
      createdAt: Date.now(),
    });
    LAST_CONTEXT.set(accountId, { ticketId, playlist, region });

    const serviceUrl = `ws://${env.publicHost}:${env.publicPort}`;

    const payloadObj = {
      bucketId,
      region,
      playlist: bucketPlaylist,
      accountId,
      ticketId,
      tid: ticketId,
      sub: accountId,
      exp: Date.now() + TICKET_TTL,
      expiresAt: new Date(Date.now() + TICKET_TTL).toISOString(),
    };

    const payloadB64 = Buffer.from(JSON.stringify(payloadObj)).toString("base64url");

    console.log(`[mm] ticket ${ticketId} | ${playlist} | ${region} | ${serviceUrl}`);

    res.json({
      serviceUrl,
      ticketType: "mms-player",
      ticketId,
      payload: payloadB64,
      signature: signPayload(payloadB64),
    });
  }
);

matchmakingRouter.get(
  "/fortnite/api/game/v2/matchmakingservice/ticket/session/:sessionId",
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

    const accountId = (req as any).account?.accountId ?? "server";
    const bucketIds = String(
      req.query.bucketIds ??
        `${res.req.cookies?.currentbuildUniqueId ?? 0}:0:${session.region ?? "NAE"}:*`
    );
    const region = bucketIds.split(":")[2] || session.region || "NAE";
    const ticketId = uuid().replace(/-/g, "");

    registerTicket(ticketId, {
      kind: "session",
      accountId,
      bucketId: bucketIds,
      region,
      playlist: normalizePlaylist(session.playlist),
      sessionId: session.id,
      maxPlayers: Number(req.query.maxPlayers ?? session.maxPublicPlayers ?? 100),
      createdAt: Date.now(),
    });

    const serviceUrl = `ws://${env.publicHost}:${env.publicPort}`;

    const payloadObj = {
      bucketIds,
      sessionId: session.id,
      region,
      playlist: normalizePlaylist(session.playlist),
      accountId,
      ticketId,
      tid: ticketId,
      sub: accountId,
      exp: Date.now() + TICKET_TTL,
      maxPlayers: Number(req.query.maxPlayers ?? session.maxPublicPlayers ?? 100),
      expiresAt: new Date(Date.now() + TICKET_TTL).toISOString(),
    };

    const payloadB64 = Buffer.from(JSON.stringify(payloadObj)).toString("base64url");

    console.log(`[mm] ticket de sessao ${ticketId} | ${session.id} | ${bucketIds}`);

    res.json({
      serviceUrl,
      ticketType: "mms-session",
      ticketId,
      payload: payloadB64,
      signature: signPayload(payloadB64),
    });
  }
);

/**
 * Warmup do servidor dedicado. E o que liga os player bots do CoreV2 (CoreAthenaBotManager):
 * o `bots` nao-nulo faz o Core criar os bots no warmup, que andam, pegam loot, lutam e contam
 * para quests. O servidor pergunta a cada 30s, depois a cada segundo ate o bus sair, e mais uma
 * vez depois.
 */
matchmakingRouter.post(
  "/fortnite/api/game/v2/matchmakingservice/warmup",
  (req, res) => {
    const body: Record<string, any> = req.body ?? {};
    const accountIds: string[] = Array.isArray(body.accountIds) ? body.accountIds : [];
    const secondsLeft = Number(body.secondsLeft);
    const phase = String(body.phase ?? "");
    const open = phase === "Warmup" && Number.isFinite(secondsLeft) && secondsLeft > 0;
    const sessionId = body.sessionId ?? null;
    const playlistName = body.playlistName ?? body.playlistId ?? null;

    console.log(
      `[mm] warmup | phase=${phase} | secondsLeft=${body.secondsLeft} | players=${accountIds.length} | playlist=${playlistName} | session=${sessionId} | bots=${BOT_COUNT} | level=${BOT_LEVEL} | fights=${BOT_FIGHT_CHANCE}%`
    );

    res.json({
      warmupSeconds: null,
      lateJoin: false,
      sessionId,
      open,
      maxPlayers: 100,
      parties: [],
      squads: [],
      noFill: [],
      bots: {
        count: BOT_COUNT,
        level: BOT_LEVEL,
        health: BOT_HEALTH,
        shield: BOT_SHIELD,
        quests: BOT_QUESTS,
        fights: BOT_FIGHT_CHANCE,
        teams: false,
        noFill: [],
      },
      botsMode: null,
      stormDestructionPercent: 0,
      takenBotNames: [],
      resultsOnce: true,
      progressOnce: true,
    });
  }
);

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

matchmakingRouter.get(
  "/fortnite/api/matchmaking/session/:sessionId",
  (req, res, next) => {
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
        BEACONPORT_i: session.beaconPort ?? 15009,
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

matchmakingRouter.post(
  "/fortnite/api/matchmaking/session/:sessionId/join",
  requireAuth,
  (req: AuthenticatedRequest, res) => {
    const s = SESSIONS.get(req.params.sessionId);

    if (!s) {
      console.log(`[mm] join em sessao inexistente: ${req.params.sessionId}`);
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

    const body: any = req.body ?? {};
    const list: string[] = Array.isArray(body.players) ? body.players : [];
    if (!Array.isArray(session.players)) session.players = [];
    for (const p of list) {
      const id = typeof p === "string" ? p : String(p?.accountId ?? p?.id ?? "");
      if (id && !session.players.includes(id)) session.players.push(id);
    }
    console.log(`[mm] players atualizado | session=${req.params.sessionId} | total=${session.players.length}`);
    res.json(sessionPayload(session));
  }
);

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
    BEACONPORT_i: session.beaconPort ?? 15009,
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

/** UpdateInternetSession (PUT) */
matchmakingRouter.put(
  "/fortnite/api/matchmaking/session/:sessionId",
  (req, res) => {
    const session = SESSIONS.get(req.params.sessionId);
    if (!session) return res.status(204).end();
    const body: any = req.body ?? {};
    if (body?.attributes && typeof body.attributes === "object") {
      for (const [k, v] of Object.entries(body.attributes)) {
        if (k === "REGION_s") session.region = String(v);
        if (k === "PLAYLISTNAME_s") session.playlist = normalizePlaylist(String(v));
        if (k === "SESSIONKEY_s") session.sessionKey = String(v);
      }
    }
    // A porta manda no modo: se ela esta no GAME_SERVERS, o update nao troca o playlist.
    const fixedPlaylist = playlistForServerPort(Number(session.serverPort));
    if (fixedPlaylist) session.playlist = fixedPlaylist;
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

matchmakingRouter.post("/fortnite/api/matchmaking/session", (req, res) => {
  const body: Record<string, any> = req.body ?? {};
  const attrs: Record<string, any> = body.attributes ?? {};

  // Diagnostico: mostra o que a GS manda ao abrir a sessao (porta, playlist, endereco).
  console.log(`[mm] session create body: ${JSON.stringify(body).slice(0, 800)}`);

  const id: string = body.id && typeof body.id === "string" ? body.id : uuid().replace(/-/g, "");
  const region = String(
    attrs.REGION_s ?? body.region ?? req.cookies?.currentbuildUniqueId ?? "NAE"
  );

  // Porta que a GS informou (se informou): o mapa GAME_SERVERS decide o modo dela.
  const reportedPort =
    Number(
      body.serverPort ??
        body.port ??
        body.serverport ??
        attrs.SERVERPORT_i ??
        attrs.SERVERPORT ??
        attrs.PORT_i ??
        0
    ) || 0;
  const byPort = reportedPort > 0 ? playlistForServerPort(reportedPort) : null;
  const playlist =
    byPort ?? normalizePlaylist(String(attrs.PLAYLISTNAME_s ?? body.playlist ?? "Playlist_DefaultSolo"));
  const mapped = gameServerForPlaylist(playlist);
  const serverPort = reportedPort > 0 ? reportedPort : mapped.port;

  const session: Record<string, any> = {
    id,
    ownerId: String(body.ownerId ?? "Server"),
    ownerName: String(body.ownerName ?? "Server"),
    serverName: String(body.serverName ?? `CoreV2 ${playlist}`),
    serverAddress: mapped.address,
    serverPort,
    maxPublicPlayers: Number(body.maxPublicPlayers ?? 100),
    openPublicPlayers: Number(body.openPublicPlayers ?? 99),
    maxPrivatePlayers: Number(body.maxPrivatePlayers ?? 0),
    openPrivatePlayers: Number(body.openPrivatePlayers ?? 0),
    allowJoinInProgress: Boolean(body.allowJoinInProgress),
    shouldAdvertise: Boolean(body.shouldAdvertise),
    isDedicated: true,
    started: Boolean(body.started),
    region,
    playlist,
    sessionKey: String(body.sessionKey ?? uuid().replace(/-/g, "").toUpperCase()),
    beaconPort: Number(attrs.BEACONPORT_i ?? 15009),
    players: [],
    createdAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + SESSION_TTL).toISOString(),
  };

  SESSIONS.set(id, session);
  console.log(
    `[mm] sessão de servidor criada: ${id} | ${playlist} | ${region} | ${mapped.address}:${serverPort} | porta=${reportedPort > 0 ? `informada pela GS (${reportedPort})` : `GAME_SERVERS (${mapped.port})`}`
  );

  res.json(sessionPayload(session));
});

matchmakingRouter.delete(
  "/fortnite/api/matchmaking/session/:sessionId",
  (req, res) => {
    SESSIONS.delete(req.params.sessionId);
    SERVERS.delete(req.params.sessionId);
    res.status(204).end();
  }
);

matchmakingRouter.delete(
  "/fortnite/api/matchmaking/session/:sessionId/players/:accountId",
  (_req, res) => {
    res.status(204).end();
  }
);
