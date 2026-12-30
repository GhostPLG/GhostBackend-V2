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
} from "../http/routes/matchmaking";

const send = (ws: WebSocket, name: string, payload: Record<string, unknown>): void => {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({ name, payload }));
    console.log(`[mm] → ${name} ${JSON.stringify(payload).slice(0, 140)}`);
  }
};

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Servidor dedicado conectado ao MMS */
export const handleServerMatchmaker = (
  ws: WebSocket,
  sessionId: string,
  accountId: string,
  playlist: string,
  region: string,
  maxPlayers: number
): void => {
  const server = registerServer(sessionId, accountId, ws, {
    ticketId: "",
    kind: "session",
    accountId,
    bucketId: "",
    region,
    playlist,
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
    `[mm] servidor registrado | session=${sessionId} | ${playlist} | ${region} | ${server.address}:${server.port}`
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
      console.log(
        `[mm] AssignMatchResult | session=${sessionId} | match=${msg.payload.matchId} | result=${msg.payload.result}`
      );
      settleAssignResult(sessionId, msg.payload.matchId, String(msg.payload.result));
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

/** Jogador (cliente) conectado ao MMS */
export const handleMatchmaker = (
  ws: WebSocket,
  accountId = "unknown",
  playlist = "playlist_defaultsolo",
  region = "NAE"
): void => {
  const ctx = getLastContext(accountId);
  const ticketId = ctx?.ticketId ?? uuid().replace(/-/g, "");
  const normalizedPlaylist = normalizePlaylist(playlist || ctx?.playlist);
  const matchRegion = region || ctx?.region || "NAE";

  let closed = false;
  ws.on("close", () => {
    closed = true;
  });

  const run = async (): Promise<void> => {
    console.log(
      `[mm] nova conexão | account=${accountId} | ${normalizedPlaylist} | ${matchRegion}`
    );

    send(ws, "StatusUpdate", { state: "Connecting" });
    await sleep(800);
    if (closed) return;

    send(ws, "StatusUpdate", {
      state: "Waiting",
      totalPlayers: 1,
      connectedPlayers: 1,
    });
    await sleep(1000);
    if (closed) return;

    send(ws, "StatusUpdate", {
      state: "Queued",
      ticketId,
      queuedPlayers: 1,
      estimatedWaitSec: 0,
    });
    await sleep(1000);
    if (closed) return;

    const matchId = uuid().replace(/-/g, "");
    const server = findRegisteredServer(normalizedPlaylist, matchRegion);

    if (server) {
      // Pareamento real: pede ao servidor para assumir a partida e espera o AssignMatchResult
      send(ws, "StatusUpdate", { state: "SessionAssignment", matchId });

      const bucketId = `${env.gameServerPort === 7777 ? "0" : "0"}:0:${matchRegion}:${normalizedPlaylist.toLowerCase()}`;
      const matchOptions = { "match.option.warmupRequiredPlayerCount": "1" };

      const assigned = awaitAssignResult(server.sessionId, matchId);

      send(server.ws, "AssignMatch", {
        matchId,
        bucketId: assignmentBucket(bucketId),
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
        // O servidor só inicia a partida quando o MMS fecha o socket dele
        setTimeout(() => {
          if (server.ws.readyState === WebSocket.OPEN) server.ws.close(1000);
        }, 200);
        return;
      }

      console.log(`[mm] servidor ${server.sessionId} recusou match ${matchId}; usando sessão fictícia`);
    }

    // Fallback (sem servidor registrado): mantém o comportamento anterior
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
