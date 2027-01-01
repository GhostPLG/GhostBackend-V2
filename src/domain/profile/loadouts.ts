import { randomUUID } from "crypto";
import type { Profile, ProfileChange } from "./Profile";

/**
 * Presets do locker (saved loadouts) — a partir do 12.21 (CL-12353830), que é o
 * caso do 12.41.
 *
 * O perfil guarda:
 *  - `items` varios `CosmeticLocker:cosmeticlocker_athena`;
 *  - `stats.attributes.loadouts`: [ids desses lockers]; `[0]` é o locker ativo
 *    (o que o jogador edita) e `[1..]` são os presets salvos;
 *  - `stats.attributes.last_applied_loadout`: id do preset vestido (ou "random");
 *  - `stats.attributes.active_loadout_index`: 0;
 *  - `stats.attributes.favorite_*`: espelho dos slots do locker ativo (é o que o
 *    lobby e o gameserver leem).
 *
 * Comandos (mesmo contrato do Core-Backend / Epic):
 *  - CopyCosmeticLoadout { sourceIndex, targetIndex, optNewNameForTarget }:
 *    copia slots+banner do locker em sourceIndex para targetIndex. Quando
 *    targetIndex == loadouts.length, cria um novo preset no fim. Quando
 *    targetIndex == 0, veste o source (e espelha os favorite_*).
 *  - DeleteCosmeticLoadout { index, fallbackLoadoutIndex, leaveNullSlot }:
 *    remove um preset salvo (nunca o 0).
 *  - SetCosmeticLockerName { lockerItem, name }
 *  - SetActiveLoadoutIndex { index }
 *  - SetRandomCosmeticLoadout { } / SetRandomCosmeticLoadoutFlag { random }
 */

const LOCKER_TEMPLATE = "cosmeticlocker:cosmeticlocker_athena";
const LOCKER_TEMPLATE_FULL = "CosmeticLocker:cosmeticlocker_athena";
export const RANDOM_LOADOUT = "random";
const MAX_SAVED_LOADOUTS = 100;

const LOCKER_SLOTS: Record<string, string> = {
  Character: "favorite_character",
  Backpack: "favorite_backpack",
  Pickaxe: "favorite_pickaxe",
  Glider: "favorite_glider",
  SkyDiveContrail: "favorite_skydivecontrail",
  Dance: "favorite_dance",
  ItemWrap: "favorite_itemwraps",
  MusicPack: "favorite_musicpack",
  LoadingScreen: "favorite_loadingscreen",
};

export interface LoadoutResult {
  changed: boolean;
  reason?: string;
}

const isRecord = (value: unknown): value is Record<string, any> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isLockerItem = (item: any): boolean =>
  isRecord(item) &&
  typeof item.templateId === "string" &&
  item.templateId.toLowerCase() === LOCKER_TEMPLATE;

const setStatChange = (
  changes: ProfileChange[],
  name: string,
  value: unknown
): void => {
  const existing = changes.find(
    (change) => change.changeType === "statModified" && change.name === name
  );
  if (existing) {
    existing.value = value;
    return;
  }
  changes.push({ changeType: "statModified", name, value });
};

const itemAttrChange = (
  changes: ProfileChange[],
  itemId: string,
  attributeName: string,
  value: unknown
): void => {
  changes.push({
    changeType: "itemAttrChanged",
    itemId,
    attributeName,
    attributeValue: value,
  });
};

/** Espelha os slots do locker ativo nos stats favorite_* (o que o lobby lê). */
const syncFavoriteFromLocker = (
  profile: Profile,
  locker: any,
  changes: ProfileChange[]
): boolean => {
  const attributes = profile.stats.attributes as Record<string, any>;
  const slots = locker?.attributes?.locker_slots_data?.slots ?? {};
  let changed = false;
  for (const [category, stat] of Object.entries(LOCKER_SLOTS)) {
    const items = slots?.[category]?.items;
    if (!Array.isArray(items)) continue;
    const current = attributes[stat];
    const value = Array.isArray(current)
      ? current.map((id: unknown, at: number) =>
          typeof items[at] === "string" ? items[at] : id
        )
      : typeof items[0] === "string"
        ? items[0]
        : current;
    if (JSON.stringify(current) !== JSON.stringify(value)) {
      attributes[stat] = value;
      setStatChange(changes, stat, value);
      changed = true;
    }
  }
  return changed;
};

/**
 * Garante `loadouts`, `active_loadout_index` e `last_applied_loadout` no perfil.
 * Se o perfil não tem nenhum locker, cria um. Idempotente.
 */
export const ensureLoadoutsState = (
  profile: Profile,
  changes: ProfileChange[] = []
): boolean => {
  const attributes = profile.stats.attributes as Record<string, any>;
  const items = profile.items as Record<string, any>;
  let changed = false;

  const lockerIds = Object.keys(items).filter((id) => isLockerItem(items[id]));
  let loadouts: string[] = Array.isArray(attributes.loadouts)
    ? attributes.loadouts.filter(
        (id: unknown): id is string => typeof id === "string" && !!items[id]
      )
    : [];

  if (loadouts.length === 0) {
    let lockerId = lockerIds[0];
    if (!lockerId) {
      lockerId = randomUUID().replace(/-/g, "");
      const locker = {
        templateId: LOCKER_TEMPLATE_FULL,
        attributes: {
          locker_name: "",
          locker_slots_data: { slots: {} },
          banner_icon_template: "",
          banner_color_template: "",
          use_count: 0,
          item_seen: true,
          favorite: false,
        },
        quantity: 1,
      };
      items[lockerId] = locker;
      changes.push({ changeType: "itemAdded", itemId: lockerId, item: locker });
    }
    loadouts = [lockerId];
  }

  if (JSON.stringify(attributes.loadouts) !== JSON.stringify(loadouts)) {
    attributes.loadouts = loadouts;
    setStatChange(changes, "loadouts", loadouts);
    changed = true;
  }

  const activeIndex = attributes.active_loadout_index;
  if (
    typeof activeIndex !== "number" ||
    !Number.isInteger(activeIndex) ||
    activeIndex < 0 ||
    activeIndex >= loadouts.length
  ) {
    attributes.active_loadout_index = 0;
    setStatChange(changes, "active_loadout_index", 0);
    changed = true;
  }

  const applied = attributes.last_applied_loadout;
  const validApplied =
    typeof applied === "string" &&
    (applied === RANDOM_LOADOUT || loadouts.includes(applied));
  if (!validApplied) {
    attributes.last_applied_loadout = loadouts[0];
    setStatChange(changes, "last_applied_loadout", loadouts[0]);
    changed = true;
  }

  return changed;
};

export const copyCosmeticLoadout = (
  profile: Profile,
  body: any,
  changes: ProfileChange[]
): LoadoutResult => {
  const ensured = ensureLoadoutsState(profile, changes);
  const attributes = profile.stats.attributes as Record<string, any>;
  const items = profile.items as Record<string, any>;
  const loadouts: string[] = attributes.loadouts;

  const sourceIndex = Number(body?.sourceIndex);
  const targetIndex = Number(body?.targetIndex);
  if (
    !Number.isInteger(sourceIndex) ||
    sourceIndex < 0 ||
    sourceIndex >= loadouts.length
  ) {
    return { changed: false, reason: `No loadout ${body?.sourceIndex}` };
  }
  if (
    !Number.isInteger(targetIndex) ||
    targetIndex < 0 ||
    targetIndex > loadouts.length ||
    targetIndex >= MAX_SAVED_LOADOUTS
  ) {
    return { changed: false, reason: `No loadout ${body?.targetIndex}` };
  }
  if (sourceIndex === targetIndex) return { changed: ensured };

  const source = items[loadouts[sourceIndex]];
  if (!isLockerItem(source)) {
    return { changed: false, reason: "Source locker not found" };
  }

  const copied = {
    locker_slots_data: structuredClone(
      source.attributes?.locker_slots_data ?? { slots: {} }
    ),
    banner_icon_template:
      typeof source.attributes?.banner_icon_template === "string"
        ? source.attributes.banner_icon_template
        : "",
    banner_color_template:
      typeof source.attributes?.banner_color_template === "string"
        ? source.attributes.banner_color_template
        : "",
  };
  const rawName = body?.optNewNameForTarget;
  const name = typeof rawName === "string" && rawName
      ? rawName.slice(0, 64)
      : null;

  // targetIndex == loadouts.length: novo preset no fim da grade.
  if (targetIndex === loadouts.length) {
    const itemId = randomUUID().replace(/-/g, "");
    const locker = {
      templateId: source.templateId,
      attributes: {
        locker_name: name ?? "",
        ...structuredClone(copied),
        use_count: 0,
        item_seen: true,
        favorite: false,
      },
      quantity: 1,
    };
    items[itemId] = locker;
    changes.push({ changeType: "itemAdded", itemId, item: locker });
    loadouts.push(itemId);
    attributes.loadouts = loadouts;
    setStatChange(changes, "loadouts", loadouts);
    console.log(
      `[loadouts] preset criado | account=${profile.accountId} | index=${targetIndex} | name=${name ?? ""}`
    );
    return { changed: true };
  }

  const targetId = loadouts[targetIndex];
  const target = items[targetId];
  if (!isLockerItem(target)) {
    return { changed: false, reason: "Target locker not found" };
  }

  let changed = ensured;
  for (const [attribute, value] of Object.entries(copied)) {
    if (JSON.stringify(target.attributes?.[attribute]) !== JSON.stringify(value)) {
      target.attributes = target.attributes ?? {};
      target.attributes[attribute] = structuredClone(value);
      itemAttrChange(changes, targetId, attribute, structuredClone(value));
      changed = true;
    }
  }
  if (name !== null && target.attributes?.locker_name !== name) {
    target.attributes.locker_name = name;
    itemAttrChange(changes, targetId, "locker_name", name);
    changed = true;
  }

  // targetIndex 0: o jogador está vestindo o preset (sourceIndex).
  if (targetIndex === 0) {
    const wornId = loadouts[sourceIndex];
    if (attributes.last_applied_loadout !== wornId) {
      attributes.last_applied_loadout = wornId;
      setStatChange(changes, "last_applied_loadout", wornId);
      changed = true;
    }
    if (attributes.use_random_loadout === true) {
      attributes.use_random_loadout = false;
      setStatChange(changes, "use_random_loadout", false);
      changed = true;
    }
    if (syncFavoriteFromLocker(profile, target, changes)) changed = true;
    console.log(
      `[loadouts] preset vestido | account=${profile.accountId} | index=${sourceIndex}`
    );
  }
  return { changed };
};

export const deleteCosmeticLoadout = (
  profile: Profile,
  body: any,
  changes: ProfileChange[]
): LoadoutResult => {
  const ensured = ensureLoadoutsState(profile, changes);
  const attributes = profile.stats.attributes as Record<string, any>;
  const items = profile.items as Record<string, any>;
  const loadouts: string[] = attributes.loadouts;

  const index = Number(body?.index);
  if (
    !Number.isInteger(index) ||
    index < 1 ||
    index >= loadouts.length
  ) {
    return { changed: false, reason: `Cannot delete loadout ${body?.index}` };
  }

  const itemId = loadouts[index];
  const remaining = loadouts.filter((_, at) => at !== index);
  delete items[itemId];
  changes.push({ changeType: "itemRemoved", itemId });
  attributes.loadouts = remaining;
  setStatChange(changes, "loadouts", remaining);

  if (attributes.last_applied_loadout === itemId) {
    attributes.last_applied_loadout = remaining[0];
    setStatChange(changes, "last_applied_loadout", remaining[0]);
  }
  if (
    typeof attributes.active_loadout_index === "number" &&
    attributes.active_loadout_index >= remaining.length
  ) {
    attributes.active_loadout_index = 0;
    setStatChange(changes, "active_loadout_index", 0);
  }
  console.log(
    `[loadouts] preset removido | account=${profile.accountId} | index=${index}`
  );
  return { changed: true };
};

export const setCosmeticLockerName = (
  profile: Profile,
  body: any,
  changes: ProfileChange[]
): LoadoutResult => {
  const items = profile.items as Record<string, any>;
  const wanted = String(body?.lockerItem ?? "").toLowerCase();
  let itemId = Object.keys(items).find((id) => id.toLowerCase() === wanted);
  if (!itemId) {
    itemId = Object.keys(items).find(
      (id) =>
        typeof items[id]?.templateId === "string" &&
        items[id].templateId.toLowerCase() === wanted
    );
  }
  if (!itemId || !isLockerItem(items[itemId])) {
    return { changed: false, reason: `No cosmetic locker ${body?.lockerItem}` };
  }
  const name = typeof body?.name === "string" ? body.name.slice(0, 64) : "";
  const target = items[itemId];
  target.attributes = target.attributes ?? {};
  if (target.attributes.locker_name === name) return { changed: false };
  target.attributes.locker_name = name;
  itemAttrChange(changes, itemId, "locker_name", name);
  return { changed: true };
};

export const setActiveLoadoutIndex = (
  profile: Profile,
  body: any,
  changes: ProfileChange[]
): LoadoutResult => {
  const ensured = ensureLoadoutsState(profile, changes);
  const attributes = profile.stats.attributes as Record<string, any>;
  const loadouts: string[] = attributes.loadouts;
  const index = Number(body?.index);
  if (!Number.isInteger(index) || index < 0 || index >= loadouts.length) {
    return { changed: false, reason: `No loadout ${body?.index}` };
  }
  if (attributes.active_loadout_index === index) return { changed: ensured };
  attributes.active_loadout_index = index;
  setStatChange(changes, "active_loadout_index", index);
  return { changed: true };
};

export const setRandomCosmeticLoadout = (
  profile: Profile,
  body: any,
  changes: ProfileChange[]
): LoadoutResult => {
  const ensured = ensureLoadoutsState(profile, changes);
  const attributes = profile.stats.attributes as Record<string, any>;
  const loadouts: string[] = attributes.loadouts;

  // SetRandomCosmeticLoadoutFlag { random: boolean }
  if (body && typeof body.random === "boolean") {
    if (attributes.use_random_loadout === body.random) {
      return { changed: ensured };
    }
    attributes.use_random_loadout = body.random;
    setStatChange(changes, "use_random_loadout", body.random);
    return { changed: true };
  }

  if (loadouts.length < 2) {
    return { changed: false, reason: "No saved loadout to pick from" };
  }
  if (attributes.last_applied_loadout === RANDOM_LOADOUT) {
    return { changed: ensured };
  }
  attributes.last_applied_loadout = RANDOM_LOADOUT;
  setStatChange(changes, "last_applied_loadout", RANDOM_LOADOUT);
  return { changed: true };
};
