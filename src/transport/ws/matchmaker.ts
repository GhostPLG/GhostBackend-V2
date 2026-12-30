import WebSocket from "ws";
import { v4 as uuid } from "uuid";
import { env } from "../../bootstrap/env";
import {
  getLastContext,
  registerSession,
  findRegisteredServer,
  awaitAssignResult,
  settleAssignResult,
  assignmentBucket,
  registerServer,
  unregisterServer,
  normalizePlaylist,
  getTicket,
  getSession,
} from "../http/routes/matchmaking";

const send = (ws: WebSocket, name: string, payload: Record<string, unknown>): void => {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({ name, payload }));
    console.log(`[mm] → ${name} ${JSON.stringify(payload).slice(0, 140)}`);
  }
};

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

const SERVER_WAIT_MS = 120_000;
const KEEPALIVE_MS = 5_000;

export const handleServerMatchmaker = (
  ws: WebSocket,
  sessionId: string,
  accountId: string,
  playlist: string,
  region: string,
  maxPlayers: number
): void => {
  const session = getSession(sessionId);
  const server = registerServer(sessionId, accountId, ws, {
    ticketId: "",
    kind: "session",
    accountId,
    bucketId: "",
    region,
    playlist: session ? normalizePlaylist(session.playlist) : normalizePlaylist(playlist),
    sessionId,
    maxPlayers,
    createdAt: Date.now(),
  });

  if (!server) {
    console.log(`[mm] sessão de servidor desconhecida: ${sessionId}`);
    ws.close(1008);
    return;
  }

  console.log(
    `[mm] servidor registrado | session=${sessionId} | ${server.playlist} | ${server.region} | ${server.address}:${server.port}`
  );

  ws.on("message", (raw) => {
    const text = raw.toString();
    if (text.trim().toLowerCase() === "ping") {
      if (ws.readyState === WebSocket.OPEN) ws.send("pong");
      return;
    }
    let msg: any;
    try {
      msg = JSON.parse(text);
    } catch {
      return;
    }
    if (msg?.name === "AssignMatchResult" && msg.payload) {
      const result = String(msg.payload.result);
      console.log(
        `[mm] AssignMatchResult | session=${sessionId} | match=${msg.payload.matchId} | result=${result}`
      );
      // "working" = ainda processando; só "ready"/"failed" fecham a atribuição
      if (result === "working") return;
      settleAssignResult(sessionId, msg.payload.matchId, result);
    }
  });

  ws.on("close", () => {
    unregisterServer(sessionId);
    console.log(`[mm] servidor saiu | session=${sessionId}`);
  });

  ws.on("error", () => {
    unregisterServer(sessionId);
  });

  send(ws, "Registered", {});
};

export const handleMatchmaker = (
  ws: WebSocket,
  accountId = "unknown",
  playlist = "playlist_defaultsolo",
  region = "NAE"
): void => {
  const ctx = getLastContext(accountId);
  const ticket = ctx ? getTicket(ctx.ticketId) : undefined;
  const ticketId = ctx?.ticketId ?? ticket?.ticketId ?? uuid().replace(/-/g, "");
  const normalizedPlaylist = normalizePlaylist(playlist || ctx?.playlist);
  const matchRegion = region || ctx?.region || "NAE";
  const ticketBucket = ticket?.bucketId || "4774386:0:NAE:playlist_defaultsolo";

  let closed = false;
  ws.on("close", () => {
    closed = true;
  });

  const run = async (): Promise<void> => {
    console.log(
      `[mm] nova conexão | account=${accountId} | ${normalizedPlaylist} | ${matchRegion}`
    );

    send(ws, "StatusUpdate", { state: "Connecting" });
    await sleep(600);
    if (closed) return;

    send(ws, "StatusUpdate", {
      state: "Waiting",
      totalPlayers: 1,
      connectedPlayers: 1,
    });
    await sleep(800);
    if (closed) return;

    send(ws, "StatusUpdate", {
      state: "Queued",
      ticketId,
      queuedPlayers: 1,
      estimatedWaitSec: 0,
    });
    if (closed) return;

    const matchId = uuid().replace(/-/g, "");

    let server = findRegisteredServer(normalizedPlaylist, matchRegion);
    if (!server) {
      console.log(
        `[mm] nenhum servidor registrado ainda — esperando até ${SERVER_WAIT_MS / 1000}s`
      );
      const deadline = Date.now() + SERVER_WAIT_MS;
      let lastPing = Date.now();
      while (Date.now() < deadline && !closed) {
        server = findRegisteredServer(normalizedPlaylist, matchRegion);
        if (server) break;
        if (Date.now() - lastPing >= KEEPALIVE_MS) {
          lastPing = Date.now();
          send(ws, "StatusUpdate", {
            state: "Queued",
            ticketId,
            queuedPlayers: 1,
            estimatedWaitSec: 0,
          });
        }
        await sleep(500);
      }
      if (server) {
        console.log(`[mm] servidor encontrado após espera: ${server.sessionId}`);
      }
      if (closed) return;
    }
    if (closed) return;

    if (server) {
      send(ws, "StatusUpdate", { state: "SessionAssignment", matchId });

      const matchOptions = { "match.option.warmupRequiredPlayerCount": "1" };

      const assigned = awaitAssignResult(server.sessionId, matchId, 10_000);

      send(server.ws, "AssignMatch", {
        matchId,
        bucketId: assignmentBucket(ticketBucket),
        matchOptions,
        matchOptionsV2: matchOptions,
        teams: [[[accountId]]],
      });

      const ok = await assigned;
      if (closed) return;

      if (ok) {
        console.log(
          `[mm] partida ${matchId} atribuida ao servidor ${server.sessionId} (${server.address}:${server.port})`
        );
        send(ws, "Play", {
          matchId,
          sessionId: server.sessionId,
          joinDelaySec: 1,
          not_after: 0,
        });
        ws.close(1000);
        setTimeout(() => {
          if (server && server.ws.readyState === WebSocket.OPEN) server.ws.close(1000);
        }, 200);
        return;
      }

      console.log(`[mm] servidor ${server.sessionId} recusou match ${matchId}`);
    }

    // Fallback (sem servidor registrado após a espera)
    const sessionId = uuid().replace(/-/g, "");
    send(ws, "StatusUpdate", { state: "SessionAssignment", matchId });

    const sessionPayload = {
      id: sessionId,
      sessionKey: uuid().replace(/-/g, "").toUpperCase(),
      ownerId: accountId,
      ownerName: "Player",
      serverName: `Ghost ${normalizedPlaylist}`,
      serverAddress: env.gameServerIp,
      serverPort: env.gameServerPort,
      playlist: normalizedPlaylist,
      region: matchRegion,
      maxPublicPlayers: 100,
      openPublicPlayers: 99,
      maxPrivatePlayers: 0,
      openPrivatePlayers: 0,
      allowJoinInProgress: false,
      shouldAdvertise: false,
      isDedicated: false,
      started: false,
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 7200_000).toISOString(),
      players: [{ accountId, displayName: "Player", ticketId }],
    };

    registerSession(sessionPayload);
    console.log(`[mm] sessão registrada: ${sessionId}`);

    await sleep(1000);
    if (closed) return;

    send(ws, "Play", {
      matchId,
      sessionId,
      joinDelaySec: 1,
      not_after: 0,
    });
    ws.close(1000);
  };

  run().catch((err) => {
    console.log("[mm] erro no fluxo do jogador:", err);
    try {
      ws.close(1011);
    } catch {}
  });
};
