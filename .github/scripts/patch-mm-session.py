import sys

path = "src/transport/http/routes/matchmaking.ts"
src = open(path, encoding="utf-8").read()

if "/heartbeat" in src:
    print("rotas ja existem")
    sys.exit(0)

block = '''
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
'''

src = src.rstrip() + "\n" + block
open(path, "w", encoding="utf-8").write(src)
print("matchmaking.ts atualizado com heartbeat/update/delete")
