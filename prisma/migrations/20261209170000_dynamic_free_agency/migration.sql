-- CreateEnum
CREATE TYPE "DfaTemperature" AS ENUM ('hot', 'normal', 'cold');

-- CreateEnum
CREATE TYPE "DfaMotivation" AS ENUM ('moneyFirst', 'wantsToWin', 'loyal', 'titleChaser');

-- CreateEnum
CREATE TYPE "DfaProfileStatus" AS ENUM ('onMarket', 'agreed', 'signed', 'closed');

-- CreateEnum
CREATE TYPE "DfaOfferKind" AS ENUM ('freeAgency', 'ownWindow', 'extension');

-- CreateEnum
CREATE TYPE "DfaOfferStatus" AS ENUM ('sent', 'countered', 'final', 'agreed', 'signed', 'declined', 'withdrawn', 'voided', 'matchWindow', 'matched', 'awaitingApproval', 'rejected', 'signedAndTraded');

-- CreateEnum
CREATE TYPE "DfaReply" AS ENUM ('meetsAsk', 'counter', 'declined', 'notEnough', 'agreed');

-- CreateEnum
CREATE TYPE "DfaFunding" AS ENUM ('capSpace', 'birdRights', 'nonBird', 'nonTaxpayerMle', 'taxpayerMle', 'roomMle', 'biAnnual', 'minimum', 'signAndTrade', 'disabledPlayerException');

-- CreateEnum
CREATE TYPE "DfaWithdrawnBy" AS ENUM ('team', 'system', 'rightsTeam');

-- CreateEnum
CREATE TYPE "DfaGroupMode" AS ENUM ('firstToAccept', 'priority');

-- CreateEnum
CREATE TYPE "DfaTier" AS ENUM ('contender', 'playoff', 'middle', 'rebuilding');

-- CreateEnum
CREATE TYPE "DfaFaCloses" AS ENUM ('playoffsStart', 'tradeDeadline');

-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.


ALTER TYPE "CalendarKey" ADD VALUE 'complianceDeadline';
ALTER TYPE "CalendarKey" ADD VALUE 'playoffsStart';

-- AlterTable
ALTER TABLE "LeaguePlayer" ADD COLUMN     "tradeBlockReason" TEXT,
ADD COLUMN     "tradeBlockedUntil" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "LeagueSettings" ADD COLUMN     "faCloses" "DfaFaCloses" NOT NULL DEFAULT 'playoffsStart',
ADD COLUMN     "moratoriumHours" INTEGER NOT NULL DEFAULT 72;

-- CreateTable
CREATE TABLE "DfaMarket" (
    "id" SERIAL NOT NULL,
    "leagueId" INTEGER NOT NULL,
    "seasonStartYear" INTEGER NOT NULL,
    "temperature" "DfaTemperature",
    "temperatureRatio" DOUBLE PRECISION,
    "temperaturePct" INTEGER NOT NULL DEFAULT 0,
    "temperatureAt" TIMESTAMP(3),
    "buyingPower" BIGINT,
    "totalMarketValue" BIGINT,
    "lockedAt" TIMESTAMP(3),
    "moratoriumAt" TIMESTAMP(3),
    "openedAt" TIMESTAMP(3),
    "inSeasonAt" TIMESTAMP(3),
    "inSeasonTempAt" TIMESTAMP(3),
    "closedAt" TIMESTAMP(3),
    "complianceDoneAt" TIMESTAMP(3),
    "optionsDoneAt" TIMESTAMP(3),
    "pausedAt" TIMESTAMP(3),
    "pausedById" INTEGER,
    "totalPausedMs" BIGINT NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "DfaMarket_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "DfaAgentTrait" (
    "id" SERIAL NOT NULL,
    "leaguePlayerId" INTEGER NOT NULL,
    "seed" TEXT NOT NULL,
    "motivation" "DfaMotivation" NOT NULL,
    "rolledAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "odds" JSONB NOT NULL,

    CONSTRAINT "DfaAgentTrait_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "DfaProfile" (
    "id" SERIAL NOT NULL,
    "leagueId" INTEGER NOT NULL,
    "marketId" INTEGER NOT NULL,
    "leaguePlayerId" INTEGER NOT NULL,
    "status" "DfaProfileStatus" NOT NULL DEFAULT 'onMarket',
    "enteredAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "rankSourceRef" TEXT,
    "rank" INTEGER,
    "age" INTEGER NOT NULL,
    "yearsOfService" INTEGER NOT NULL,
    "isTop15" BOOLEAN NOT NULL,
    "minimumTrack" BOOLEAN NOT NULL,
    "isRestricted" BOOLEAN NOT NULL DEFAULT false,
    "homeTeamId" INTEGER,
    "yearsWithTeam" INTEGER NOT NULL DEFAULT 0,
    "homeHasBird" BOOLEAN NOT NULL DEFAULT false,
    "seed" TEXT NOT NULL,
    "motivation" "DfaMotivation" NOT NULL,
    "floorPct" DOUBLE PRECISION NOT NULL,
    "patienceDays" INTEGER NOT NULL,
    "rangePosition" DOUBLE PRECISION NOT NULL,
    "tieBreak" DOUBLE PRECISION NOT NULL,
    "franchiseIcon" BOOLEAN NOT NULL DEFAULT false,
    "yearsWanted" INTEGER NOT NULL,
    "wantsOption" BOOLEAN NOT NULL,
    "marketValue" INTEGER NOT NULL,
    "marketBasis" JSONB NOT NULL,
    "agePct" INTEGER NOT NULL,
    "temperaturePct" INTEGER NOT NULL DEFAULT 0,
    "baseAsk" INTEGER NOT NULL,
    "bumpPct" INTEGER NOT NULL DEFAULT 0,
    "ask" INTEGER NOT NULL,
    "floor" INTEGER NOT NULL,
    "rangeLow" INTEGER NOT NULL,
    "rangeHigh" INTEGER NOT NULL,
    "maxSalary" INTEGER NOT NULL,
    "minSalary" INTEGER NOT NULL,
    "patienceEndsAt" TIMESTAMP(3),
    "nearingAlertAt" TIMESTAMP(3),
    "decisionAt" TIMESTAMP(3),
    "clockEndsAt" TIMESTAMP(3),
    "lastDropAt" TIMESTAMP(3),
    "dropsApplied" INTEGER NOT NULL DEFAULT 0,
    "barredTeamIds" INTEGER[],
    "decidedAt" TIMESTAMP(3),
    "chosenOfferId" INTEGER,
    "decisionNote" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "DfaProfile_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "DfaOffer" (
    "id" SERIAL NOT NULL,
    "leagueId" INTEGER NOT NULL,
    "leaguePlayerId" INTEGER NOT NULL,
    "teamId" INTEGER NOT NULL,
    "profileId" INTEGER,
    "kind" "DfaOfferKind" NOT NULL,
    "status" "DfaOfferStatus" NOT NULL DEFAULT 'sent',
    "seasonStartYear" INTEGER NOT NULL,
    "funding" "DfaFunding" NOT NULL,
    "contractType" "ContractType" NOT NULL DEFAULT 'standard',
    "salaries" INTEGER[],
    "shape" TEXT NOT NULL DEFAULT 'flat',
    "changePct" INTEGER NOT NULL DEFAULT 0,
    "playerOption" BOOLEAN NOT NULL DEFAULT false,
    "teamOption" BOOLEAN NOT NULL DEFAULT false,
    "guarantees" TEXT[],
    "twoWay" BOOLEAN NOT NULL DEFAULT false,
    "value" INTEGER NOT NULL DEFAULT 0,
    "aav" INTEGER NOT NULL DEFAULT 0,
    "adjustments" JSONB NOT NULL DEFAULT '[]',
    "offersUsed" INTEGER NOT NULL DEFAULT 1,
    "burnedBridge" BOOLEAN NOT NULL DEFAULT false,
    "cooldownUntil" TIMESTAMP(3),
    "isFinal" BOOLEAN NOT NULL DEFAULT false,
    "finalUsed" BOOLEAN NOT NULL DEFAULT false,
    "sentAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "replyDueAt" TIMESTAMP(3),
    "repliedAt" TIMESTAMP(3),
    "reply" "DfaReply",
    "counterAsk" INTEGER,
    "message" TEXT,
    "groupId" INTEGER,
    "groupRank" INTEGER,
    "withdrawnAt" TIMESTAMP(3),
    "withdrawnBy" "DfaWithdrawnBy",
    "closedReason" TEXT,
    "agreedAt" TIMESTAMP(3),
    "confirmDeadline" TIMESTAMP(3),
    "signedAt" TIMESTAMP(3),
    "contractId" INTEGER,
    "isOfferSheet" BOOLEAN NOT NULL DEFAULT false,
    "matchTeamId" INTEGER,
    "matchDeadline" TIMESTAMP(3),
    "matchReminderAt" TIMESTAMP(3),
    "isQualifyingOffer" BOOLEAN NOT NULL DEFAULT false,
    "isSignAndTrade" BOOLEAN NOT NULL DEFAULT false,
    "sntTradeId" INTEGER,
    "sntRightsTeamId" INTEGER,
    "sntApprovedAt" TIMESTAMP(3),
    "createdById" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "DfaOffer_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "DfaOfferRevision" (
    "id" SERIAL NOT NULL,
    "offerId" INTEGER NOT NULL,
    "seq" INTEGER NOT NULL,
    "event" TEXT NOT NULL,
    "status" "DfaOfferStatus" NOT NULL,
    "salaries" INTEGER[],
    "playerOption" BOOLEAN NOT NULL,
    "teamOption" BOOLEAN NOT NULL,
    "funding" "DfaFunding" NOT NULL,
    "value" INTEGER NOT NULL,
    "adjustments" JSONB NOT NULL,
    "counterAsk" INTEGER,
    "note" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "DfaOfferRevision_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "DfaOfferGroup" (
    "id" SERIAL NOT NULL,
    "leagueId" INTEGER NOT NULL,
    "teamId" INTEGER NOT NULL,
    "seasonStartYear" INTEGER NOT NULL,
    "funding" "DfaFunding" NOT NULL,
    "mode" "DfaGroupMode" NOT NULL DEFAULT 'firstToAccept',
    "priority" INTEGER NOT NULL,
    "timeoutDefault" TEXT NOT NULL DEFAULT 'confirm',
    "pendingOfferId" INTEGER,
    "pendingDeadline" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "DfaOfferGroup_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "DfaTeamStrength" (
    "id" SERIAL NOT NULL,
    "leagueId" INTEGER NOT NULL,
    "teamId" INTEGER NOT NULL,
    "computedOn" DATE NOT NULL,
    "standingsScore" DOUBLE PRECISION,
    "rosterScore" DOUBLE PRECISION NOT NULL,
    "rosterAvgRank" DOUBLE PRECISION NOT NULL,
    "strength" DOUBLE PRECISION NOT NULL,
    "place" INTEGER NOT NULL,
    "tier" "DfaTier" NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "DfaTeamStrength_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "DfaLeak" (
    "id" SERIAL NOT NULL,
    "leagueId" INTEGER NOT NULL,
    "leaguePlayerId" INTEGER,
    "kind" TEXT NOT NULL,
    "isReal" BOOLEAN NOT NULL,
    "insider" TEXT NOT NULL,
    "text" TEXT NOT NULL,
    "newsId" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "DfaLeak_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PushSubscription" (
    "id" SERIAL NOT NULL,
    "userId" INTEGER NOT NULL,
    "endpoint" TEXT NOT NULL,
    "p256dh" TEXT NOT NULL,
    "auth" TEXT NOT NULL,
    "userAgent" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastUsedAt" TIMESTAMP(3),
    "failedAt" TIMESTAMP(3),

    CONSTRAINT "PushSubscription_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "DfaMarket_leagueId_seasonStartYear_key" ON "DfaMarket"("leagueId", "seasonStartYear");

-- CreateIndex
CREATE UNIQUE INDEX "DfaAgentTrait_leaguePlayerId_key" ON "DfaAgentTrait"("leaguePlayerId");

-- CreateIndex
CREATE INDEX "DfaProfile_leagueId_status_idx" ON "DfaProfile"("leagueId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "DfaProfile_marketId_leaguePlayerId_key" ON "DfaProfile"("marketId", "leaguePlayerId");

-- CreateIndex
CREATE INDEX "DfaOffer_leagueId_status_idx" ON "DfaOffer"("leagueId", "status");

-- CreateIndex
CREATE INDEX "DfaOffer_profileId_status_idx" ON "DfaOffer"("profileId", "status");

-- CreateIndex
CREATE INDEX "DfaOffer_teamId_status_idx" ON "DfaOffer"("teamId", "status");

-- CreateIndex
CREATE INDEX "DfaOffer_replyDueAt_idx" ON "DfaOffer"("replyDueAt");

-- CreateIndex
CREATE UNIQUE INDEX "DfaOffer_kind_leaguePlayerId_teamId_seasonStartYear_key" ON "DfaOffer"("kind", "leaguePlayerId", "teamId", "seasonStartYear");

-- CreateIndex
CREATE INDEX "DfaOfferRevision_offerId_seq_idx" ON "DfaOfferRevision"("offerId", "seq");

-- CreateIndex
CREATE INDEX "DfaOfferGroup_leagueId_teamId_seasonStartYear_idx" ON "DfaOfferGroup"("leagueId", "teamId", "seasonStartYear");

-- CreateIndex
CREATE INDEX "DfaTeamStrength_leagueId_computedOn_idx" ON "DfaTeamStrength"("leagueId", "computedOn");

-- CreateIndex
CREATE UNIQUE INDEX "DfaTeamStrength_leagueId_teamId_computedOn_key" ON "DfaTeamStrength"("leagueId", "teamId", "computedOn");

-- CreateIndex
CREATE INDEX "DfaLeak_leagueId_createdAt_idx" ON "DfaLeak"("leagueId", "createdAt");

-- CreateIndex
CREATE INDEX "DfaLeak_leaguePlayerId_idx" ON "DfaLeak"("leaguePlayerId");

-- CreateIndex
CREATE UNIQUE INDEX "PushSubscription_endpoint_key" ON "PushSubscription"("endpoint");

-- CreateIndex
CREATE INDEX "PushSubscription_userId_idx" ON "PushSubscription"("userId");

-- AddForeignKey
ALTER TABLE "DfaMarket" ADD CONSTRAINT "DfaMarket_leagueId_fkey" FOREIGN KEY ("leagueId") REFERENCES "League"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DfaAgentTrait" ADD CONSTRAINT "DfaAgentTrait_leaguePlayerId_fkey" FOREIGN KEY ("leaguePlayerId") REFERENCES "LeaguePlayer"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DfaProfile" ADD CONSTRAINT "DfaProfile_leagueId_fkey" FOREIGN KEY ("leagueId") REFERENCES "League"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DfaProfile" ADD CONSTRAINT "DfaProfile_marketId_fkey" FOREIGN KEY ("marketId") REFERENCES "DfaMarket"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DfaProfile" ADD CONSTRAINT "DfaProfile_leaguePlayerId_fkey" FOREIGN KEY ("leaguePlayerId") REFERENCES "LeaguePlayer"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DfaOffer" ADD CONSTRAINT "DfaOffer_leagueId_fkey" FOREIGN KEY ("leagueId") REFERENCES "League"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DfaOffer" ADD CONSTRAINT "DfaOffer_leaguePlayerId_fkey" FOREIGN KEY ("leaguePlayerId") REFERENCES "LeaguePlayer"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DfaOffer" ADD CONSTRAINT "DfaOffer_teamId_fkey" FOREIGN KEY ("teamId") REFERENCES "Team"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DfaOffer" ADD CONSTRAINT "DfaOffer_profileId_fkey" FOREIGN KEY ("profileId") REFERENCES "DfaProfile"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DfaOffer" ADD CONSTRAINT "DfaOffer_groupId_fkey" FOREIGN KEY ("groupId") REFERENCES "DfaOfferGroup"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DfaOfferRevision" ADD CONSTRAINT "DfaOfferRevision_offerId_fkey" FOREIGN KEY ("offerId") REFERENCES "DfaOffer"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DfaOfferGroup" ADD CONSTRAINT "DfaOfferGroup_teamId_fkey" FOREIGN KEY ("teamId") REFERENCES "Team"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DfaTeamStrength" ADD CONSTRAINT "DfaTeamStrength_teamId_fkey" FOREIGN KEY ("teamId") REFERENCES "Team"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PushSubscription" ADD CONSTRAINT "PushSubscription_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

