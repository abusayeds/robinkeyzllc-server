-- CreateEnum
CREATE TYPE "ArchiveSection" AS ENUM ('importStart', 'settings', 'standings', 'teams', 'contracts', 'freeAgency', 'draft', 'rankings');

-- CreateEnum
CREATE TYPE "ContractEnd" AS ENUM ('expired', 'waived', 'optionDeclined');

-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.


ALTER TYPE "LeagueActivityKind" ADD VALUE 'settingsChange';
ALTER TYPE "LeagueActivityKind" ADD VALUE 'calendarChange';
ALTER TYPE "LeagueActivityKind" ADD VALUE 'recordEdit';

-- AlterTable
ALTER TABLE "Contract" ADD COLUMN     "declinedOption" JSONB,
ADD COLUMN     "endedAt" TIMESTAMP(3),
ADD COLUMN     "endedHow" "ContractEnd";

-- AlterTable
ALTER TABLE "LeagueActivity" ADD COLUMN     "seasonStartYear" INTEGER;

-- AlterTable
ALTER TABLE "LeagueNewsItem" ADD COLUMN     "seasonStartYear" INTEGER;

-- CreateTable
CREATE TABLE "LeagueSeasonArchive" (
    "id" SERIAL NOT NULL,
    "leagueId" INTEGER NOT NULL,
    "seasonStartYear" INTEGER NOT NULL,
    "section" "ArchiveSection" NOT NULL,
    "data" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "LeagueSeasonArchive_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "LeagueSeasonArchive_leagueId_seasonStartYear_section_key" ON "LeagueSeasonArchive"("leagueId", "seasonStartYear", "section");

-- AddForeignKey
ALTER TABLE "LeagueSeasonArchive" ADD CONSTRAINT "LeagueSeasonArchive_leagueId_fkey" FOREIGN KEY ("leagueId") REFERENCES "League"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- Backfill: the season each existing news post and activity row belongs to.
-- A row written before a rollover started belongs to the season it left;
-- everything else to the league's current season.
UPDATE "LeagueNewsItem" n SET "seasonStartYear" = COALESCE(
  (SELECT r."fromSeasonStartYear" FROM "LeagueRollover" r
    WHERE r."leagueId" = n."leagueId" AND r."startedAt" > n."createdAt"
    ORDER BY r."toSeasonStartYear" ASC LIMIT 1),
  (SELECT CAST(split_part(l."season", '-', 1) AS INTEGER) FROM "League" l WHERE l."id" = n."leagueId"));

UPDATE "LeagueActivity" a SET "seasonStartYear" = COALESCE(
  (SELECT r."fromSeasonStartYear" FROM "LeagueRollover" r
    WHERE r."leagueId" = a."leagueId" AND r."startedAt" > a."createdAt"
    ORDER BY r."toSeasonStartYear" ASC LIMIT 1),
  (SELECT CAST(split_part(l."season", '-', 1) AS INTEGER) FROM "League" l WHERE l."id" = a."leagueId"));

-- Backfill: an import league's starting snapshot, from its last confirmed
-- import (the rows are kept exactly as typed).
INSERT INTO "LeagueSeasonArchive" ("leagueId", "seasonStartYear", "section", "data")
SELECT b."leagueId", b."seasonStartYear", 'importStart',
  jsonb_build_object(
    'importedAt', b."confirmedAt",
    'filename', b."filename",
    'rows', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'line', r."lineNumber",
        'teamId', r."teamId",
        'team', COALESCE(t."name", r."rawTeam"),
        'playerId', r."playerId",
        'player', COALESCE(p."name", r."rawPlayer"),
        'rowType', r."rowType",
        'birdYears', r."rawBirdYears",
        'contractType', r."rawContractType",
        'signedVia', r."rawSignedVia",
        'signedSeason', r."rawSignedSeason",
        'previousRecord', r."rawPreviousRecord",
        'seasons', r."rawSeasons"
      ) ORDER BY r."lineNumber")
      FROM "ImportRow" r
      LEFT JOIN "Team" t ON t."id" = r."teamId"
      LEFT JOIN "Player" p ON p."id" = r."playerId"
      WHERE r."batchId" = b."id"), '[]'::jsonb))
FROM (
  SELECT DISTINCT ON ("leagueId") * FROM "ImportBatch"
  WHERE "status" = 'confirmed' AND "confirmedAt" IS NOT NULL
  ORDER BY "leagueId", "confirmedAt" DESC
) b
ON CONFLICT DO NOTHING;
