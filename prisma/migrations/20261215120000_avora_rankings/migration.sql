-- CreateEnum
CREATE TYPE "SeasonBlendPreset" AS ENUM ('nbaStyle', 'balanced', 'conservative');

-- CreateEnum
CREATE TYPE "ContractRankSource" AS ENUM ('live', 'priorLocked', 'unranked');

-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.


ALTER TYPE "SyncJob" ADD VALUE 'rankings';
ALTER TYPE "SyncJob" ADD VALUE 'rankingLock';
ALTER TYPE "SyncJob" ADD VALUE 'rankingWeights';
ALTER TYPE "SyncJob" ADD VALUE 'rankingBackfill';

-- AlterTable
ALTER TABLE "LeagueSettings" ADD COLUMN     "seasonBlendPreset" "SeasonBlendPreset" NOT NULL DEFAULT 'nbaStyle';

-- AlterTable
ALTER TABLE "PlayerSeasonAverage" ADD COLUMN     "fga" DOUBLE PRECISION,
ADD COLUMN     "fgm" DOUBLE PRECISION,
ADD COLUMN     "fta" DOUBLE PRECISION,
ADD COLUMN     "ftm" DOUBLE PRECISION;

-- CreateTable
CREATE TABLE "RankingSettings" (
    "id" INTEGER NOT NULL DEFAULT 1,
    "poolSize" INTEGER NOT NULL DEFAULT 300,
    "poolPasses" INTEGER NOT NULL DEFAULT 3,
    "categoryCap" DOUBLE PRECISION NOT NULL DEFAULT 3,
    "gameCutoff" INTEGER NOT NULL DEFAULT 15,
    "noPriorGameCutoff" INTEGER NOT NULL DEFAULT 10,
    "payCurve" JSONB NOT NULL,
    "enabledBlendPresets" "SeasonBlendPreset"[] DEFAULT ARRAY['nbaStyle']::"SeasonBlendPreset"[],
    "updatedById" INTEGER,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "RankingSettings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CategoryWeights" (
    "season" INTEGER NOT NULL,
    "weights" JSONB NOT NULL,
    "source" TEXT NOT NULL DEFAULT 'starting',
    "fromSeason" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CategoryWeights_pkey" PRIMARY KEY ("season")
);

-- CreateTable
CREATE TABLE "PlayerScoreNightly" (
    "id" SERIAL NOT NULL,
    "runDate" DATE NOT NULL,
    "season" INTEGER NOT NULL,
    "bdlPlayerId" INTEGER NOT NULL,
    "playerId" INTEGER,
    "gamesPlayed" INTEGER NOT NULL,
    "zPts" DOUBLE PRECISION,
    "zReb" DOUBLE PRECISION,
    "zAst" DOUBLE PRECISION,
    "zStl" DOUBLE PRECISION,
    "zBlk" DOUBLE PRECISION,
    "zFg3m" DOUBLE PRECISION,
    "zTo" DOUBLE PRECISION,
    "zFgPct" DOUBLE PRECISION,
    "zFtPct" DOUBLE PRECISION,
    "score" DOUBLE PRECISION,
    "liveRank" INTEGER,
    "contractRank" INTEGER,
    "contractScore" DOUBLE PRECISION,
    "contractSource" "ContractRankSource" NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PlayerScoreNightly_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PlayerSeasonScore" (
    "id" SERIAL NOT NULL,
    "season" INTEGER NOT NULL,
    "bdlPlayerId" INTEGER NOT NULL,
    "playerId" INTEGER,
    "gamesPlayed" INTEGER NOT NULL,
    "score" DOUBLE PRECISION,
    "liveRank" INTEGER,
    "zPts" DOUBLE PRECISION,
    "zReb" DOUBLE PRECISION,
    "zAst" DOUBLE PRECISION,
    "zStl" DOUBLE PRECISION,
    "zBlk" DOUBLE PRECISION,
    "zFg3m" DOUBLE PRECISION,
    "zTo" DOUBLE PRECISION,
    "zFgPct" DOUBLE PRECISION,
    "zFtPct" DOUBLE PRECISION,
    "contractRank" INTEGER,
    "contractScore" DOUBLE PRECISION,
    "contractSource" "ContractRankSource" NOT NULL,
    "carriedFromSeason" INTEGER,
    "origin" TEXT NOT NULL DEFAULT 'lock',
    "lockedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PlayerSeasonScore_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "PlayerScoreNightly_season_runDate_idx" ON "PlayerScoreNightly"("season", "runDate");

-- CreateIndex
CREATE INDEX "PlayerScoreNightly_playerId_runDate_idx" ON "PlayerScoreNightly"("playerId", "runDate");

-- CreateIndex
CREATE UNIQUE INDEX "PlayerScoreNightly_runDate_bdlPlayerId_key" ON "PlayerScoreNightly"("runDate", "bdlPlayerId");

-- CreateIndex
CREATE INDEX "PlayerSeasonScore_playerId_season_idx" ON "PlayerSeasonScore"("playerId", "season");

-- CreateIndex
CREATE UNIQUE INDEX "PlayerSeasonScore_season_bdlPlayerId_key" ON "PlayerSeasonScore"("season", "bdlPlayerId");

-- AddForeignKey
ALTER TABLE "RankingSettings" ADD CONSTRAINT "RankingSettings_updatedById_fkey" FOREIGN KEY ("updatedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PlayerScoreNightly" ADD CONSTRAINT "PlayerScoreNightly_playerId_fkey" FOREIGN KEY ("playerId") REFERENCES "Player"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PlayerSeasonScore" ADD CONSTRAINT "PlayerSeasonScore_playerId_fkey" FOREIGN KEY ("playerId") REFERENCES "Player"("id") ON DELETE SET NULL ON UPDATE CASCADE;

