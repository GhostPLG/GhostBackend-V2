import {
  Profile,
  ProfileChange,
  bumpRevision,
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

export class ProfileRepository {
  async load(accountId: string, profileId: string): Promise<Profile> {
    const doc = await ProfileModel.findOne({ accountId, profileId }).lean();
    if (doc) return doc.data as unknown as Profile;

    const created = emptyProfile(accountId, profileId);
    await ProfileModel.create({
      accountId,
      profileId,
      rev: 0,
      data: created as unknown as Record<string, unknown>,
    });
    return created;
  }

  /**
   * Gravação incondicional. Usada para semear um perfil novo (rev 0 → 1).
   * Não há revisão anterior para comparar, então não é CAS.
   */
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

  /**
   * CAS por revisão. NÃO incrementa rvn — quem incrementa é o comando.
   * Se a revisão esperada não bater, retorna null.
   */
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

  /**
   * Chapter 2 (12.x, `xpOnlySeason: true`): antes de gravar o athena,
   *  - mantém nível de season e tier do passe andando juntos nos dois sentidos
   *    (XP sobe o nível → tier acompanha; comprar tier sobe o nível e o accountLevel);
   *  - concede os emblemas de nível (seasonRewards), idempotente por posse;
   *  - resgata automaticamente as daily quests já em `Completed`;
   *  - reconcilia as recompensas dos tiers alcançados.
   *
   * Roda em todo save, então qualquer caminho que altere nível, tier, quest ou
   * compra de tier passa por aqui.
   */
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

      // 1) nível e tier andam juntos nos dois sentidos.
      //    Comprar tier grava book_level acima do nível; aqui o nível (e o
      //    accountLevel) sobe para acompanhar, sem esperar o próximo XP.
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

      // 2) tier do passe = nível de season, limitado ao total de tiers (100)
      const tier = Math.min(effectiveLevel, maxTier);
      if (attributes.book_level !== tier || attributes.book_xp !== 0) {
        attributes.book_level = tier;
        attributes.book_xp = 0;
        setStatChange(changes, "book_level", tier);
        setStatChange(changes, "book_xp", 0);
      }

      // 3) emblemas de nível de season (100/150/200/250/300 na 12.41)
      grantSeasonRewardsForLevel(
        working,
        table.seasonRewards,
        0,
        effectiveLevel,
        changes
      );

      // 4) daily quests completas são resgatadas sozinhas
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

      // 5) recompensas dos tiers alcançados (claims por season:track:level evitam repetir)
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
      bumpRevision(working);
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
