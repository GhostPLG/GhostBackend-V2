import "./botDefaults";
import express from "express";
import cookieParser from "cookie-parser";
import http from "http";
import rateLimit from "express-rate-limit";
import { env } from "./env";
import { connectDatabase } from "./db";
import { notFoundHandler } from "../transport/http/middleware/error";
import { oauthRouter } from "../transport/http/routes/oauth";
import { accountRouter } from "../transport/http/routes/account";
import { contentRouter } from "../transport/http/routes/content";
import { mcpRouter } from "../transport/http/routes/mcp";
import { loadoutsRouter } from "../transport/http/routes/loadouts";
import { dedicatedServerRouter } from "../transport/http/routes/dedicatedServer";
import { questClientRouter } from "../transport/http/routes/questClient";
import { matchRewardsRouter } from "../transport/http/routes/matchRewards";
import { matchmakingRouter } from "../transport/http/routes/matchmaking";
import { attachWebSocket } from "../transport/ws";
import { gameRouter } from "../transport/http/routes/game";
import { cloudstorageRouter } from "../transport/http/routes/cloudstorage";
import { gameServerRouter } from "../transport/http/routes/gameServer";
import { PROFILE_IDS } from "../infrastructure/catalog/fortnite";
import { profileLoader } from "../infrastructure/catalog/ProfileLoader";
import { createConsecutiveLogFilter } from "../infrastructure/logging/consecutiveLogFilter";
import { battlePassXpLootMiddleware } from "../transport/http/middleware/battlePassXpLoot";
import { chapter2LevelDeltaMiddleware } from "../transport/http/middleware/chapter2LevelDelta";
import { warmupBotsMiddleware } from "../transport/http/middleware/warmupBots";
import { questDiagMiddleware } from "../transport/http/middleware/questDiag";

const app = express();
const logRequest = createConsecutiveLogFilter();

const isLoopback = (value?: string): boolean => {
  const address = String(value ?? "").toLowerCase();
  return (
    address === "::1" ||
    address.startsWith("127.") ||
    address.startsWith("::ffff:127.")
  );
};

// Limiter mais restritivo para endpoints críticos
const oauthLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10, // 10 tentativas de login por IP
  message: {
    errorCode: "errors.com.epicgames.account.oauth.too_many_attempts",
    errorMessage: "Too many login attempts, please wait before trying again",
    numericErrorCode: 1017,
    originatingService: "any",
    intent: "prod",
  },
  // Só o /account/api/oauth/token é limitado, e nunca para loopback: a GS
  // (127.0.0.1) pede token o tempo todo e tomava lockout de centenas de segundos.
  skip: (req) =>
    req.path !== "/account/api/oauth/token" ||
    isLoopback(req.socket.remoteAddress),
  standardHeaders: true,
  legacyHeaders: false,
});

app.use((req, _res, next) => {
  const key = `${req.method} ${req.path}`;
  logRequest(key, `[req] ${req.method} ${req.originalUrl}`);
  next();
});
const cloudStorageUploadParser = express.raw({
  type: () => true,
  limit: "10mb",
});
app.use((req, res, next) => {
  const path = req.originalUrl.split("?")[0].toLowerCase();
  if (
    req.method === "PUT" &&
    path.startsWith("/fortnite/api/cloudstorage/user/")
  ) {
    return cloudStorageUploadParser(req, res, next);
  }
  next();
});
app.use(express.json({ limit: "10mb" }));
app.use(express.urlencoded({ extended: true }));
app.use(cookieParser());

// Limitar tentativas de login sem bloquear o tráfego normal do jogo.
app.use(oauthLimiter);

// Corrige a resposta dos perfis: XP de temporada também entra no lootList.
app.use(battlePassXpLootMiddleware);

// Chapter 2: level/accountLevel no delta da compra, giftbox, estilos das skins.
app.use(chapter2LevelDeltaMiddleware);

// Warmup do matchmaking: bots.count vem do env (0 por padrão) na hora da resposta.
app.use(warmupBotsMiddleware);

// Diagnóstico: loga o corpo das rotas de progresso de quest (antes dos handlers).
app.use(questDiagMiddleware);

app.use(oauthRouter);
app.use(accountRouter);
app.use(contentRouter);
app.use(gameRouter);
app.use(cloudstorageRouter);
// O relatório de fim de partida com XP/medalhas (accoladeXp/accolades) precisa vir ANTES do
// gameServerRouter, que trata o mesmo caminho só para diárias e recusaria um resultado sem place.
app.use(matchRewardsRouter);
app.use(gameServerRouter);
app.use(dedicatedServerRouter);
// Stat events das quests do cliente (UpdateQuestClientObjectives) precisam vencer o `/:command`
// genérico do mcpRouter, que responderia delta vazio.
app.use(questClientRouter);
// Presets do locker (CopyCosmeticLoadout etc.) precisam vir ANTES do mcpRouter,
// que tem a rota genérica /:command que responderia delta vazio.
app.use(loadoutsRouter);
app.use(mcpRouter);
app.use(matchmakingRouter);

app.use(notFoundHandler);

const server = http.createServer(app);

// WebSocket na MESMA porta do HTTP: resolve o problema de porta dupla
// e funciona com a DLL do launcher apontando tudo para 127.0.0.1:3551.
attachWebSocket(server);

const bootstrap = async (): Promise<void> => {
  await connectDatabase();

  profileLoader.load();

  const missing = PROFILE_IDS.filter((id) => !profileLoader.has(id));
  if (missing.length > 0) {
    console.warn(`[catalog] perfis ausentes: ${missing.join(", ")}`);
  }

  server.listen(env.port, () => {
    console.log(`[http] escutando em http://${env.publicHost}:${env.port}`);
    console.log(`[ws]   matchmaking em ws://${env.publicHost}:${env.port}`);
  });

  server.on("error", (err: NodeJS.ErrnoException) => {
    if (err.code === "EADDRINUSE") {
      console.error(`[fatal] porta ${env.port} já está em uso`);
      process.exit(1);
    }
    throw err;
  });
};

let shuttingDown = false;

const shutdown = (reason: string, err?: unknown): void => {
  if (shuttingDown) return;
  shuttingDown = true;

  console.error(`[fatal] ${reason}`, err instanceof Error ? err.stack : err);
  server.close(() => {
    console.error("[fatal] servidor fechado, encerrando");
    process.exit(1);
  });

  // não deixa conexão pendurada segurar o processo
  setTimeout(() => process.exit(1), 5_000).unref();
};

process.on("uncaughtException", (err) => shutdown("exceção não capturada", err));
process.on("unhandledRejection", (err) => shutdown("promessa rejeitada", err));

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));

bootstrap().catch((err) => {
  console.error("[fatal]", err);
  process.exit(1);
});
