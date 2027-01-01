import {
  Profile,
  ProfileChange,
  emptyProfile,
} from "../../domain/profile/Profile";
import { ProfileModel } from "./schemas/profile";
import { getBattlePassRewardTable } from "../catalog/BattlePassRewards";
import { getDailyQuests } from "../catalog/DailyQuests";
import { grantSeasonRewardsForLevel } from "../../domain/profile/seasonRewards";
import {
  claimDailyQuestReward,
  reconcileBattlePassRewards,
} from "../../domain/profile/commands";

const REWARD_CLAIMS_ATTRIBUTE = "battle_pass_rewards_granted";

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

/**
 * Recompensa que não vive no inventário do athena: `Currency:`/`AccountResource:`
 * saem para o common_core ou viram stat — não servem para decidir se o tier já
 * foi entregue.
 */
const NOT_IN_ATHENA = /^(currency|accountresource):/i;

/**
 * Repara o atributo `battle_pass_rewards_granted` (chaves `season:trilha:tier`
 * usadas pelo reconcile para não conceder duas vezes).
 *
 * No Chapter 2 a recompensa de tier é concedida sozinha conforme o tier sobe.
 * Se a chave de um tier já entregue estiver faltando, o reconcile re-concede
 * aquele tier e os itens voltam para o gift box a cada compra.
 *
 * Regra:
 *  - tier abaixo do book_level: já foi entregue por definição → marca;
 *  - tier igual ao book_level: marca se pelo menos uma recompensa de cosmético
 *    dele já está no inventário (evita marcar perfil novo, que ainda vai
 *    receber o tier 1 pelo reconcile).
 * Marcar não concede nem remove item nenhum.
 */
const repairRewardClaims = (
  profile: Profile,
  table: {
    paidRewards: Array<Record<string, number>>;
    freeRewards: Array<Record<string, number>>;
  },
  season: number,
  changes?: ProfileChange[]
): number => {
  const attributes = profile.stats.attributes;
  const rawClaims = attributes[REWARD_CLAIMS_ATTRIBUTE];
  const claims: string[] = Array.isArray(rawClaims)
    ? rawClaims.filter((claim): claim is string => typeof claim === "string")
    : [];
  const claimed = new Set(claims);

  const bookLevel = Number(attributes.book_level ?? 1);
  if (!Number.isSafeInteger(bookLevel) || bookLevel < 1) return 0;

  const owned = new Set(
    Object.values(profile.items).map((item) => item.templateId.toLowerCase())
  );

  const tracks: Array<{
    name: "free" | "paid";
    tiers: Array<Record<string, number>>;
  }> = [{ name: "free", tiers: table.freeRewards }];
  if (attributes.book_purchased === true) {
    tracks.push({ name: "paid", tiers: table.paidRewards });
  }

  let added = 0;
  for (const track of tracks) {
    const last = Math.min(bookLevel, track.tiers.length);
    for (let level = 1; level <= last; level += 1) {
      const key = `${season}:${track.name}:${level}`;
      if (claimed.has(key)) continue;
      const tier = track.tiers[level - 1];
      if (!tier) continue;
      const templateIds = Object.keys(tier).filter(
        (templateId) => !NOT_IN_ATHENA.test(templateId)
      );
      const anyOwned = templateIds.some((templateId) =>
        owned.has(templateId.toLowerCase())
      );
      const belowCurrentTier = level < bookLevel;
      if (!belowCurrentTier && !anyOwned && templateIds.length > 0) continue;
      claims.push(key);
      claimed.add(key);
      added += 1;
    }
  }

  if (added > 0) {
    attributes[REWARD_CLAIMS_ATTRIBUTE] = claims;
    if (changes) setStatChange(changes, REWARD_CLAIMS_ATTRIBUTE, claims);
  }
  return added;
};

export class ProfileRepository {
  async load(accountId: string, profileId: string): Promise<Profile> {
    const doc = await ProfileModel.findOne({ accountId, profileId }).lean();
    if (doc) {
      const loaded = doc.data as unknown as Profile;
      if (profileId === "athena") {
        const season = Number(loaded.stats?.attributes?.season_num);
        if (Number.isSafeInteger(season) && season >= 1) {
          try {
            const table = getBattlePassRewardTable(season);
            if (table.xpOnlySeason === true) {
              const repaired = repairRewardClaims(loaded, table, season);
              if (repaired > 0) {
                console.log(
                  `[ch2][claims] ${repaired} tier(s) marcados como reclamados | account=${accountId} | tier=${loaded.stats.attributes.book_level}`
                );
              }
            }
          } catch {
            // nunca derruba o load
          }
        }
      }
      return loaded;
    }

    const created = emptyProfile(accountId, profileId);
    await ProfileModel.create({
      accountId,
      profileId,
      rev: 0,
      data: created as unknown as Record<string, unknown>,
    });
    return created;
  }

  async save(profile: Profile): Promise<Profile | null> {
    const finalized = await this.finalizeChapter2Profile(profile);
    const result = await ProfileModel.findOneAndUpdate(
      { accountId: finalized.accountId, profileId: finalized.profileId },
      {
        $set: {
          data: finalized as unknown as Record<string, unknown>,
          rev: finalized.rvn,
        },
      },
      { new: true, upsert: true }
    ).lean();

    if (!result) return null;
    return result.data as unknown as Profile;
  }

  async saveIfRevision(
    profile: Profile,
    expectedRevision: number
  ): Promise<Profile | null> {
    const finalized = await this.finalizeChapter2Profile(profile);
    const result = await ProfileModel.findOneAndUpdate(
      {
        accountId: finalized.accountId,
        profileId: finalized.profileId,
        rev: expectedRevision,
      },
      {
        $set: {
          data: finalized as unknown as Record<string, unknown>,
          rev: finalized.rvn,
        },
      },
      { new: true }
    ).lean();

    if (!result) return null;
    return result.data as unknown as Profile;
  }

  private async finalizeChapter2Profile(profile: Profile): Promise<Profile> {
    if (profile.profileId !== "athena") return profile;

    const season = profile.stats.attributes.season_num;
    if (
      typeof season !== "number" ||
      !Number.isSafeInteger(season) ||
      season < 1
    ) {
      return profile;
    }

    const level = profile.stats.attributes.level;
    if (typeof level !== "number" || !Number.isSafeInteger(level) || level < 1) {
      return profile;
    }

    let table: ReturnType<typeof getBattlePassRewardTable>;
    try {
      table = getBattlePassRewardTable(season);
    } catch (error) {
      return profile;
    }
    if (table.xpOnlySeason !== true) return profile;

    const maxTier = Math.max(table.paidRewards.length, table.freeRewards.length);
    if (maxTier < 1) return profile;

    try {
      const currencyProfileId = season === 2 ? "profile0" : "common_core";
      const currencyDoc = await ProfileModel.findOne({
        accountId: profile.accountId,
        profileId: currencyProfileId,
      }).lean();
      const storedCurrency = currencyDoc
        ? (currencyDoc.data as unknown as Profile)
        : emptyProfile(profile.accountId, currencyProfileId);

      let working = structuredClone(profile);
      let currency = structuredClone(storedCurrency);
      const changes: ProfileChange[] = [];
      const currencyChanges: ProfileChange[] = [];
      const attributes = working.stats.attributes;

      let effectiveLevel = level;
      const rawBookLevel = attributes.book_level;
      if (
        typeof rawBookLevel === "number" &&
        Number.isSafeInteger(rawBookLevel) &&
        rawBookLevel > level
      ) {
        effectiveLevel = Math.min(
          rawBookLevel,
          maxTier,
          table.numSeasonLevels
        );
        attributes.level = effectiveLevel;
        attributes.xp = 0;
        setStatChange(changes, "level", effectiveLevel);
        setStatChange(changes, "xp", 0);
        const currentAccountLevel = Number(attributes.accountLevel ?? level);
        if (
          !Number.isSafeInteger(currentAccountLevel) ||
          currentAccountLevel < effectiveLevel
        ) {
          attributes.accountLevel = effectiveLevel;
          setStatChange(changes, "accountLevel", effectiveLevel);
        }
      }

      const tier = Math.min(effectiveLevel, maxTier);
      if (attributes.book_level !== tier || attributes.book_xp !== 0) {
        attributes.book_level = tier;
        attributes.book_xp = 0;
        setStatChange(changes, "book_level", tier);
        setStatChange(changes, "book_xp", 0);
      }

      repairRewardClaims(working, table, season, changes);

      grantSeasonRewardsForLevel(
        working,
        table.seasonRewards,
        0,
        effectiveLevel,
        changes
      );

      const dailyTemplates = new Set(
        getDailyQuests(season).map((definition) =>
          definition.templateId.toLowerCase()
        )
      );
      if (dailyTemplates.size > 0) {
        const questIds = Object.keys(working.items).filter(
          (itemId) =>
            dailyTemplates.has(working.items[itemId].templateId.toLowerCase()) &&
            working.items[itemId].attributes?.quest_state === "Completed"
        );
        for (const questId of questIds) {
          const claimed = claimDailyQuestReward(working, currency, questId, table);
          if (!claimed.ok) continue;
          working = claimed.changedProfile;
          currency = claimed.changedCurrencyProfile;
          changes.push(...claimed.profileChanges);
          currencyChanges.push(...claimed.currencyProfileChanges);
        }
      }

      const reconciled = reconcileBattlePassRewards(
        working,
        currency,
        table,
        season
      );
      changes.push(...reconciled.athenaChanges);
      currencyChanges.push(...reconciled.commonCoreChanges);

      if (currencyChanges.length > 0) {
        const currencyRevision = (currency.rvn ?? 0) + 1;
        currency.rvn = currencyRevision;
        currency.commandRevision = currencyRevision;
        currency.updatedAt = new Date().toISOString();
        await ProfileModel.findOneAndUpdate(
          { accountId: profile.accountId, profileId: currencyProfileId },
          {
            $set: {
              data: currency as unknown as Record<string, unknown>,
              rev: currencyRevision,
            },
          },
          { upsert: true, new: true }
        ).lean();
      }

      if (changes.length === 0) return profile;
      return working;
    } catch (error) {
      console.warn(
        `[ch2] falha ao finalizar o perfil athena (${profile.accountId}):`,
        error instanceof Error ? error.message : error
      );
      return profile;
    }
  }
}
