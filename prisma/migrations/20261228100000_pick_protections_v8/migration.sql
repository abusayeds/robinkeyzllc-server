-- CreateEnum
CREATE TYPE "PickChoiceMode" AS ENUM ('better', 'worse');

-- CreateEnum
CREATE TYPE "PickDealStatus" AS ENUM ('pending', 'swapped', 'notUsed', 'decided');

-- AlterEnum
ALTER TYPE "PickProtectionOutcome" ADD VALUE 'changesEachYear';

-- AlterEnum
ALTER TYPE "TradeAssetKind" ADD VALUE 'pickChoice';

-- AlterTable
ALTER TABLE "DraftPick" ADD COLUMN     "keptByTeamId" INTEGER,
ADD COLUMN     "protectionSteps" JSONB,
ADD COLUMN     "secondRounds" JSONB;

-- AlterTable
ALTER TABLE "LeagueSettings" ADD COLUMN     "blockBottomLotteryProtections" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN     "lotteryTeams" INTEGER,
ADD COLUMN     "maxPickProtection" INTEGER;

-- AlterTable
ALTER TABLE "TradeAsset" ADD COLUMN     "choiceMode" "PickChoiceMode",
ADD COLUMN     "choicePickIds" INTEGER[] DEFAULT ARRAY[]::INTEGER[],
ADD COLUMN     "protectionSteps" JSONB,
ADD COLUMN     "secondRounds" JSONB,
ADD COLUMN     "swapTopN" INTEGER,
ADD COLUMN     "swapWithPickId" INTEGER;

-- CreateTable
CREATE TABLE "PickSwap" (
    "id" SERIAL NOT NULL,
    "leagueId" INTEGER NOT NULL,
    "tradeId" INTEGER,
    "seasonStartYear" INTEGER NOT NULL,
    "round" INTEGER NOT NULL,
    "givingPickId" INTEGER NOT NULL,
    "holderPickId" INTEGER NOT NULL,
    "protectionTopN" INTEGER,
    "status" "PickDealStatus" NOT NULL DEFAULT 'pending',
    "result" TEXT,
    "note" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PickSwap_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PickChoice" (
    "id" SERIAL NOT NULL,
    "leagueId" INTEGER NOT NULL,
    "tradeId" INTEGER,
    "seasonStartYear" INTEGER NOT NULL,
    "round" INTEGER NOT NULL,
    "mode" "PickChoiceMode" NOT NULL,
    "pickIds" INTEGER[],
    "fromTeamId" INTEGER NOT NULL,
    "toTeamId" INTEGER NOT NULL,
    "status" "PickDealStatus" NOT NULL DEFAULT 'pending',
    "chosenPickId" INTEGER,
    "result" TEXT,
    "note" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PickChoice_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "DraftResolution" (
    "id" SERIAL NOT NULL,
    "leagueId" INTEGER NOT NULL,
    "draftId" INTEGER NOT NULL,
    "seasonStartYear" INTEGER NOT NULL,
    "before" JSONB NOT NULL,
    "results" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "DraftResolution_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "PickSwap_leagueId_seasonStartYear_idx" ON "PickSwap"("leagueId", "seasonStartYear");

-- CreateIndex
CREATE INDEX "PickChoice_leagueId_seasonStartYear_idx" ON "PickChoice"("leagueId", "seasonStartYear");

-- CreateIndex
CREATE UNIQUE INDEX "DraftResolution_draftId_key" ON "DraftResolution"("draftId");

-- CreateIndex
CREATE INDEX "DraftResolution_leagueId_idx" ON "DraftResolution"("leagueId");

-- AddForeignKey
ALTER TABLE "PickSwap" ADD CONSTRAINT "PickSwap_leagueId_fkey" FOREIGN KEY ("leagueId") REFERENCES "League"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PickChoice" ADD CONSTRAINT "PickChoice_leagueId_fkey" FOREIGN KEY ("leagueId") REFERENCES "League"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DraftResolution" ADD CONSTRAINT "DraftResolution_leagueId_fkey" FOREIGN KEY ("leagueId") REFERENCES "League"("id") ON DELETE CASCADE ON UPDATE CASCADE;
