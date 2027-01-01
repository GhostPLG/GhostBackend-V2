import fs from "fs";
import path from "path";
import type { Profile, ProfileChange } from "./Profile";

export interface VariantEntry {
  channel: string;
  active: string;
  owned: string[];
}

interface RawVariantChannel {
  channel?: unknown;
  default?: unknown;
  options?: unknown;
  unlocked?: unknown;
}

type CosmeticsVariantsConfig = Record<string, RawVariantChannel[]>;

/**
 * Estilos das skins (Chapter 2, 12.x).
 *
 * O perfil guarda os estilos em `item.attributes.variants`, no formato
 * `[{ channel, active, owned }]`, com os TAGS CURTOS do gamedata
 * (`"Material"`, `"Mat2"`). O cliente põe de volta os prefixos
 * `Cosmetics.Variant.Channel.` e `Cosmetics.Variant.Property.` ao ler.
 *
 * Dois problemas resolvidos aqui:
 *  1. O cliente 12.41 manda `variantUpdates` com os nomes COMPLETOS
 *     (`Cosmetics.Variant.Channel.Material` / `Cosmetics.Variant.Property.Mat2`).
 *     Se o perfil guarda o nome completo, o cliente prefixa de novo e o estilo
 *     nunca casa — o estilo não aplica. Aqui os nomes são reduzidos ao tag curto.
 *  2. Um cosmético sem `variants` no perfil aparece com todos os estilos
 *     bloqueados. O gamedata diz quais vêm desbloqueados (`unlocked`) e qual é o
 *     padrão (`default`); `Config/cosmetics_variants.json` (opcional) traz isso e
 *     os defaults são preenchidos no load/save.
 */

const configPath = path.join(
  __dirname,
  "..",
  "..",
  "..",
  "Config",
  "cosmetics_variants.json"
);

let cachedConfig: CosmeticsVariantsConfig | null | undefined;

const loadConfig = (): CosmeticsVariantsConfig => {
  if (cachedConfig !== undefined) return cachedConfig ?? {};
  try {
    if (!fs.existsSync(configPath)) {
      cachedConfig = null;
      return {};
    }
    const parsed: unknown = JSON.parse(fs.readFileSync(configPath, "utf-8"));
    cachedConfig =
      parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as CosmeticsVariantsConfig)
        : null;
  } catch {
    cachedConfig = null;
  }
  return cachedConfig ?? {};
};

const PREFIX = /^Cosmetics\.Variant\.(?:Channel|Property)\./i;

/** Tira `Cosmetics.Variant.Channel.` / `Cosmetics.Variant.Property.` do nome. */
export const stripStylePrefix = (value: unknown): string => {
  const text = String(value ?? "").trim();
  return text.replace(PREFIX, "");
};

const findCosmeticKey = (templateId: string): string | undefined => {
  const config = loadConfig();
  const wanted = templateId.toLowerCase();
  return Object.keys(config).find((key) => key.toLowerCase() === wanted);
};

const uniqueLower = (values: string[]): string[] => {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    const key = value.toLowerCase();
    if (!value || seen.has(key)) continue;
    seen.add(key);
    out.push(value);
  }
  return out;
};

/** Os estilos que o cosmético já traz desbloqueados, pelo gamedata. */
export const defaultVariants = (templateId: string): VariantEntry[] => {
  const config = loadConfig();
  const key = findCosmeticKey(templateId);
  if (!key) return [];
  const raw = config[key];
  if (!Array.isArray(raw)) return [];

  const out: VariantEntry[] = [];
  for (const entry of raw) {
    const channel = stripStylePrefix(entry?.channel);
    if (!channel) continue;
    const active = stripStylePrefix(entry?.default) || undefined;
    const unlocked = Array.isArray(entry?.unlocked)
      ? entry.unlocked.map((tag) => stripStylePrefix(tag)).filter(Boolean)
      : [];
    const options = Array.isArray(entry?.options)
      ? entry.options.map((tag) => stripStylePrefix(tag)).filter(Boolean)
      : [];
    const first = active ?? unlocked[0] ?? options[0];
    if (!first) continue;
    out.push({
      channel,
      active: first,
      owned: uniqueLower([first, ...unlocked]),
    });
  }
  return out;
};

/** Normaliza um array de variants vindo do perfil (nomes com prefixo, duplicados). */
export const normalizeVariantsArray = (value: unknown): VariantEntry[] => {
  if (!Array.isArray(value)) return [];
  const out: VariantEntry[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== "object") continue;
    const record = entry as Record<string, unknown>;
    const channel = stripStylePrefix(record.channel);
    if (!channel) continue;
    const active = stripStylePrefix(record.active);
    const owned = Array.isArray(record.owned)
      ? record.owned.map((tag) => stripStylePrefix(tag)).filter(Boolean)
      : [];;
    const withActive = active ? uniqueLower([active, ...owned]) : uniqueLower(owned);
    const fallback = active || withActive[0];
    if (!fallback) continue;
    out.push({ channel, active: fallback, owned: withActive.length ? withActive : [fallback] });
  }
  return out;
};

/**
 * Junta os defaults do gamedata com o que o item já tem no perfil:
 * canais que o item ainda não tem entram com o padrão + os desbloqueados;
 * canais que o item tem mantêm active e ganham os owned do default.
 */
export const mergeVariants = (templateId: string, held: unknown): VariantEntry[] => {
  const defaults = defaultVariants(templateId);
  const heldNorm = normalizeVariantsArray(held);
  if (!defaults.length) return heldNorm;

  const merged: VariantEntry[] = defaults.map((def) => {
    const current = heldNorm.find(
      (entry) => entry.channel.toLowerCase() === def.channel.toLowerCase()
    );
    if (!current) return def;
    const owned = uniqueLower([...current.owned, ...def.owned]);
    const active = current.active || def.active;
    return { channel: def.channel, active, owned: uniqueLower([active, ...owned]) };
  });
  for (const entry of heldNorm) {
    if (merged.some((m) => m.channel.toLowerCase() === entry.channel.toLowerCase())) continue;
    merged.push(entry);
  }
  return merged;
};

/** Normaliza os `variantUpdates` do body (nomes completos → tags curtos). */
export const normalizeVariantUpdates = (value: unknown): unknown => {
  if (!Array.isArray(value)) return value;
  return value.map((entry) => {
    if (!entry || typeof entry !== "object") return entry;
    const record = entry as Record<string, unknown>;
    const next: Record<string, unknown> = { ...record };
    if (typeof record.channel === "string") next.channel = stripStylePrefix(record.channel);
    if (typeof record.active === "string") next.active = stripStylePrefix(record.active);
    return next;
  });
};

/**
 * Percorre o perfil e conserta os `variants` de cada item (normaliza nomes e
 * completa os canais padrão do gamedata). Retorna quantos itens mudaram.
 */
export const normalizeProfileVariants = (
  profile: Profile,
  changes?: ProfileChange[]
): number => {
  let changed = 0;
  for (const [itemId, item] of Object.entries(profile.items)) {
    if (!item || typeof item.templateId !== "string") continue;
    const held = Array.isArray(item.attributes?.variants)
      ? item.attributes.variants
      : [];
    const hasDefaults = defaultVariants(item.templateId).length > 0;
    if (!hasDefaults && held.length === 0) continue;
    const next = mergeVariants(item.templateId, held);
    if (JSON.stringify(next) === JSON.stringify(held)) continue;
    item.attributes = { ...item.attributes, variants: next };
    changes?.push({
      changeType: "itemAttrChanged",
      itemId,
      attributeName: "variants",
      attributeValue: next,
    });
    changed += 1;
  }
  return changed;
};
