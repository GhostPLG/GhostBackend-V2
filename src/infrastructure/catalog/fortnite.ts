import { Profile, ProfileItem } from "../../domain/profile/Profile";
import { profileLoader } from "./ProfileLoader";

export const PROFILE_IDS = [
  "athena",
  "common_core",
  "common_public",
  "campaign",
  "creative",
  "metadata",
  "profile0",
  "theater0",
  "collections",
  "collection_book_people0",
  "collection_book_schematics0",
  "outpost0",
] as const;

export type ProfileId = (typeof PROFILE_IDS)[number];

export const isProfileId = (value: string): value is ProfileId =>
  profileLoader.has(value);

/**
 * Itens que toda conta nova do Battle Royale recebe: apenas os defaults do jogo
 * (
 * - CosmeticLocker:cosmeticlocker_athena — o locker obrigatório para equipar;
 * - AthenaPickaxe:DefaultPickaxe — picareta padrão;
 * - AthenaGlider:DefaultGlider — planador padrão;
 * - AthenaDance:eid_dancemoves — dança padrão.
 * Qualquer outro item que venha no template é removido no seed.
 */
const ATHENA_DEFAULT_TEMPLATE_IDS = new Set<string>([
  "cosmeticlocker:cosmeticlocker_athena",
  "athenapickaxe:defaultpickaxe",
  "athenaglider:defaultglider",
  "athenadance:eid_dancemoves",
]);

const ATHENA_LOCKER_TEMPLATE = "cosmeticlocker:cosmeticlocker_athena";

/** Slots do locker nos valores padrão (nada equipado além dos defaults). */
const ATHENA_DEFAULT_SLOTS: Record<string, string[]> = {
  Character: [""],
  Backpack: [""],
  SkyDiveContrail: [""],
  Pickaxe: ["AthenaPickaxe:DefaultPickaxe"],
  Glider: ["AthenaGlider:DefaultGlider"],
  Dance: ["AthenaDance:eid_dancemoves", "", "", "", "", ""],
  ItemWrap: ["", "", "", "", "", "", "", ""],
  LoadingScreen: [""],
  MusicPack: [""],
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Reduz um perfil athena recém-criado aos itens defaults: mantém só o locker e os
 * três defaults (picareta, glider, dança), e reescreve os slots do locker para
 * os valores padrão. Nada de itens extras vindos do template.
 */
const applyAthenaDefaults = (profile: Profile): Profile => {
  const items: Record<string, ProfileItem> = {};
  for (const [itemId, item] of Object.entries(profile.items)) {
    if (ATHENA_DEFAULT_TEMPLATE_IDS.has(item.templateId.toLowerCase())) {
      items[itemId] = item;
    }
  }

  for (const item of Object.values(items)) {
    if (item.templateId.toLowerCase() !== ATHENA_LOCKER_TEMPLATE) continue;
    const slotsData = item.attributes?.locker_slots_data;
    if (!isRecord(slotsData)) continue;
    const slots = isRecord(slotsData.slots) ? slotsData.slots : {};
    for (const [slotName, defaultItems] of Object.entries(ATHENA_DEFAULT_SLOTS)) {
      const slot = isRecord(slots[slotName]) ? slots[slotName] : {};
      slots[slotName] = { ...slot, items: [...defaultItems] };
    }
    slotsData.slots = slots;
  }

  return { ...profile, items };
};

/**
 * Não há mais campos inventados aqui.
 * Conteúdo vem dos templates JSON compartilhados entre as builds suportadas.
 */
export const seedProfile = (
  accountId: string,
  profileId: ProfileId,
  season = 4
): Profile => {
  const profile = profileLoader.instantiate(profileId, accountId);
  if (profileId === "athena") {
    profile.stats.attributes.season_num = season;
    return applyAthenaDefaults(profile);
  }
  return profile;
};
