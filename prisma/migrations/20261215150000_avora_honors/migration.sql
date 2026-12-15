-- CreateEnum
CREATE TYPE "HonorType" AS ENUM ('mvfp', 'allFantasy1', 'allFantasy2', 'allFantasy3', 'allCategory');

-- AlterTable
ALTER TABLE "DfaProfile" ADD COLUMN     "honorsEligible" BOOLEAN NOT NULL DEFAULT false;

-- CreateTable
CREATE TABLE "PlayerHonor" (
    "id" SERIAL NOT NULL,
    "season" INTEGER NOT NULL,
    "bdlPlayerId" INTEGER NOT NULL,
    "playerId" INTEGER,
    "honor" "HonorType" NOT NULL,
    "category" TEXT NOT NULL DEFAULT '',
    "rank" INTEGER,
    "value" DOUBLE PRECISION,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PlayerHonor_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "LeaguePriorHonor" (
    "id" SERIAL NOT NULL,
    "leagueId" INTEGER NOT NULL,
    "playerId" INTEGER NOT NULL,
    "season" INTEGER NOT NULL,
    "honor" "HonorType" NOT NULL,
    "category" TEXT NOT NULL DEFAULT '',
    "createdById" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "LeaguePriorHonor_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "PlayerHonor_playerId_idx" ON "PlayerHonor"("playerId");

-- CreateIndex
CREATE UNIQUE INDEX "PlayerHonor_season_bdlPlayerId_honor_category_key" ON "PlayerHonor"("season", "bdlPlayerId", "honor", "category");

-- CreateIndex
CREATE INDEX "LeaguePriorHonor_leagueId_season_idx" ON "LeaguePriorHonor"("leagueId", "season");

-- CreateIndex
CREATE UNIQUE INDEX "LeaguePriorHonor_leagueId_playerId_season_honor_category_key" ON "LeaguePriorHonor"("leagueId", "playerId", "season", "honor", "category");

-- AddForeignKey
ALTER TABLE "PlayerHonor" ADD CONSTRAINT "PlayerHonor_playerId_fkey" FOREIGN KEY ("playerId") REFERENCES "Player"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LeaguePriorHonor" ADD CONSTRAINT "LeaguePriorHonor_leagueId_fkey" FOREIGN KEY ("leagueId") REFERENCES "League"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LeaguePriorHonor" ADD CONSTRAINT "LeaguePriorHonor_playerId_fkey" FOREIGN KEY ("playerId") REFERENCES "Player"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LeaguePriorHonor" ADD CONSTRAINT "LeaguePriorHonor_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

