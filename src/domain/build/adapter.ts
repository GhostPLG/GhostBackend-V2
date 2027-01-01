import { v1Adapter } from "./v1_11";
import { v4Adapter } from "./v4_2";
import { v6Adapter } from "./v6";
import { v7Adapter } from "./v7_40";
import { v12Adapter } from "./v12_41";

/**
 * Diferenças de contrato entre builds vivem aqui, não espalhadas nas rotas.
 * A 6.31 usa rvn === commandRevision e não precisa de fullProfileUpdate
 * por divergência (comportamento que muda a partir da 12.20).
 */
export interface BuildAdapter {
  readonly build: number;
  readonly cl: string;
  readonly season: number;
  readonly seasonBegin: string;
  readonly seasonTemplateId: string;
  readonly seasonStorefront: string;
  readonly lobbyEvent: string;
  readonly backgroundStage: string;
  readonly supportsItemShop: boolean;
  readonly supportsBattlePass: boolean;
  readonly supportsDailyQuests: boolean;
  readonly supportsDailyQuestReroll: boolean;
  unifyRevisions(): boolean;
  supportsLockerVariants(): boolean;
  catalogTransform<T>(catalog: T): T;
}

export const parseBuildFromUserAgent = (userAgent: string | undefined): number => {
  if (!userAgent) return 0;
  // Ex.: "Fortnite/++Fortnite+Release-1.11-CL-3807424 Windows/..."
  const match = userAgent.match(/Release-(\d+)\.(\d+)/);
  if (!match) return 0;
  return Number(match[1]) * 100 + Number(match[2]);
};

export const resolveAdapter = (userAgent: string | undefined): BuildAdapter => {
  const build = parseBuildFromUserAgent(userAgent);
  if (build >= 700 && build < 800) return v7Adapter;
  if (build === 1241) return v12Adapter;
  if (build === 631) return v6Adapter;
  if (build === 111) return v1Adapter;
  if (build === 402) return v4Adapter;
  // Build mais nova que qualquer adaptador conhecido não pode cair calada no v4:
  // era isso que fazia um cliente 12.41 subir como se fosse 4.02.
  if (build >= 800) {
    console.warn(`[build] build ${build} sem adaptador; usando v4Adapter`);
  }
  return v4Adapter;
};
