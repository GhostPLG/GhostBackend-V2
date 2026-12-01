import { Request, Response, Router } from "express";
import { resolveAdapter } from "../../../domain/build/adapter";
import {
  getItemShopCatalog,
  getStorefrontTimeWindow,
} from "../../../infrastructure/catalog/ItemShop";

export const contentRouter = Router();

const modeMessage = (subtitle: string, description: string) => ({
  _type: "CommonUI Simple Message",
  message: {
    image: "",
    hidden: false,
    messagetype: "normal",
    _type: "CommonUI Simple Message Base",
    title: subtitle,
    body: description,
    spotlight: false,
  },
});

const sendContentPages = (req: Request, res: Response): void => {
  const now = new Date().toISOString();
  const adapter = resolveAdapter(req.get("user-agent"));
  const backgroundStage = adapter.backgroundStage;
  const requestedLocale =
    (typeof req.query.lang === "string" ? req.query.lang : undefined) ??
    req.get("accept-language")?.split(",")[0].trim() ??
    "en-US";
  const isPortuguese = requestedLocale.toLowerCase().startsWith("pt");
  const locale = isPortuguese ? "pt-BR" : "en-US";

  res.json({
    _title: "Fortnite Game",
    _locale: locale,
    _noIndex: false,
    _activeDate: now,
    lastModified: now,
    lobby: {
      backgroundimage: "",
      stage: backgroundStage,
      _title: "lobby",
      _activeDate: now,
      lastModified: now,
      _locale: locale,
    },
    dynamicbackgrounds: {
      backgrounds: {
        backgrounds: [
          {
            stage: backgroundStage,
            _type: "DynamicBackground",
            key: "lobby",
          },
          {
            stage: backgroundStage,
            _type: "DynamicBackground",
            key: "vault",
          },
        ],
        _type: "DynamicBackgroundList",
      },
      _title: "dynamicbackgrounds",
      _noIndex: false,
      _activeDate: now,
      lastModified: now,
      _locale: locale,
      _templateName: "FortniteGameDynamicBackgrounds",
    },
    subgames: [],
    subgameselectdata: {
      _title: "subgameselectdata",
      battleRoyale: modeMessage(
        isPortuguese ? "PvP para 100 Jogadores" : "100 Player PvP",
        isPortuguese
          ? "Battle Royale PvP para 100 Jogadores.\n\nO progresso no PvE não afeta o Battle Royale."
          : "100 Player PvP Battle Royale.\n\nPvE progress does not affect Battle Royale."
      ),
      saveTheWorld: modeMessage(
        isPortuguese
          ? "PvE Cooperativo"
          : "Co-op PvE",
        isPortuguese
          ? "Aventura cooperativa PvE de combate à tempestade!"
          : "Cooperative PvE storm-fighting adventure!"
      ),
      saveTheWorldUnowned: modeMessage(
        isPortuguese
          ? "PvE Cooperativo"
          : "Co-op PvE",
        isPortuguese
          ? "Aventura cooperativa PvE de combate à tempestade!"
          : "Cooperative PvE storm-fighting adventure!"
      ),
      _activeDate: now,
      lastModified: now,
      _locale: locale,
    },
    battlepass: { _type: "BattlePass", track: [] },
  });
};

// Lightswitch: o cliente pergunta quais serviços estão de pé.
contentRouter.get("/lightswitch/api/service/bulk/status", (_req, res) => {
  res.json([
    {
      serviceInstanceId: "fortnite",
      status: "UP",
      message: "fortnite is up.",
      maintenanceUri: null,
      overrideCatalogIds: ["a7f138b2e51945ffbfdacc1af0541053"],
      allowedActions: ["PLAY", "DOWNLOAD"],
      banned: false,
      launcherInfoDTO: {
        appName: "Fortnite",
        catalogItemId: "4fe75bbc5a674f4f9b356b5c90567da5",
        namespace: "fn",
      },
    },
  ]);
});

contentRouter.get("/lightswitch/api/service/Fortnite/status", (_req, res) => {
  res.json({
    serviceInstanceId: "fortnite",
    status: "UP",
    message: "fortnite is up.",
    maintenanceUri: null,
    allowedActions: ["PLAY", "DOWNLOAD"],
    banned: false,
  });
});

// Builds locais esperam "NO_UPDATE" para não tentar atualizar.
contentRouter.get("/fortnite/api/version", (req, res) => {
  resolveAdapter(req.headers["user-agent"]);
  res.json({ app: "fortnite", serverDate: new Date().toISOString(), buildUniqueId: "0" });
});

contentRouter.get("/fortnite/api/versioncheck/*", (_req, res) => {
  res.json({
    type: "NO_UPDATE",
    app: "fortnite",
    serverDate: new Date().toISOString(),
  });
});

contentRouter.get("/fortnite/api/v2/versioncheck/:platform", (_req, res) => {
  res.json({ type: "NO_UPDATE" });
});

contentRouter.get("/fortnite/api/versioncheck/:platform", (_req, res) => {
  res.json({ type: "NO_UPDATE" });
});

contentRouter.get("/fortnite/api/receipts/v1/account/:accountId/receipts", (_req, res) => {
  res.json([]);
});

contentRouter.get("/fortnite/api/game/v2/creative/discovery/surface/*", (_req, res) => {
  res.json({ panels: [] });
});

contentRouter.post("/fortnite/api/game/v2/creative/discovery/surface/*", (_req, res) => {
  res.json({ panels: [] });
});

// Timeline — o lobby consulta para montar o calendário de eventos.
contentRouter.get("/fortnite/api/calendar/v1/timeline", (req, res) => {
  const adapter = resolveAdapter(req.get("user-agent"));
  const now = new Date();
  const { start, end } = getStorefrontTimeWindow(now);
  const activeUntil = "9999-01-01T00:00:00.000Z";
  const activeSince =
    adapter.season === 6
      ? "2020-01-01T00:00:00.000Z"
      : adapter.seasonBegin;
  const eventTypes = [
    `EventFlag.Season${adapter.season}`,
    adapter.lobbyEvent,
  ];
  if (adapter.season === 6) {
    eventTypes.push(
      "EventFlag.LTM_Fortnitemares",
      "EventFlag.LTM_LilKevin",
      "EventFlag.Fortnitemares",
      "EventFlag.FortnitemaresPhase1",
      "POI0",
      "EventFlag.FortnitemaresPhase2"
    );
  }
  const activeEvents = eventTypes.map((eventType) => ({
    eventType,
    activeUntil,
    activeSince,
  }));

  res.json({
    channels: {
      "client-events": {
        states: [
          {
            validFrom: start.toISOString(),
            activeEvents,
            state: {
              activeStorefronts: adapter.supportsItemShop
                ? [
                    "BRDailyStorefront",
                    "BRWeeklyStorefront",
                    "BRSeasonStorefront",
                    adapter.seasonStorefront,
                  ]
                : [],
              eventNamedWeights: {},
              seasonNumber: adapter.season,
              seasonTemplateId: adapter.seasonTemplateId,
              matchXpBonusPoints: 0,
              seasonBegin: activeSince,
              seasonEnd: activeUntil,
              seasonDisplayedEnd: activeUntil,
              weeklyStoreEnd: end.toISOString(),
              stwEventStoreEnd: end.toISOString(),
              stwWeeklyStoreEnd: end.toISOString(),
              sectionStoreEnds: {},
              dailyStoreEnd: end.toISOString(),
            },
          },
        ],
        cacheExpire: end.toISOString(),
      },
    },
    cacheExpire: end.toISOString(),
    eventsTimeOffsetHrs: 0,
    currentTime: now.toISOString(),
  });
});

contentRouter.get("/fortnite/contentpages/*", (req, res) => {
  sendContentPages(req, res);
});

contentRouter.get("/content/api/pages/*", (req, res) => {
  sendContentPages(req, res);
});

contentRouter.get("/fortnite/api/storefront/v2/catalog", (req, res) => {
  const adapter = resolveAdapter(req.get("user-agent"));
  res.json(getItemShopCatalog(adapter.season));
});

contentRouter.get("/fortnite/api/storefront/v2/keychain", (_req, res) => {
  res.json(["STW_Announcement", "BattleBreaks", "SaveTheWorldGeneral", "BRDrop"]);
});

contentRouter.get("/affiliate/api/public/affiliates/slug/:slug", (req, res) => {
  res.json({
    id: "0",
    slug: req.params.slug,
    displayName: req.params.slug,
    status: "ACTIVE",
    verified: false,
  });
});