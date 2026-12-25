import { Profile } from "../../domain/profile/Profile";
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
  }
  return profile;
};
