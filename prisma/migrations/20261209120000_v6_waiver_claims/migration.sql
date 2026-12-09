-- CreateEnum
CREATE TYPE "WaiverStatus" AS ENUM ('onWaivers', 'claimed', 'cleared');

-- CreateEnum
CREATE TYPE "WaiverClaimStatus" AS ENUM ('pending', 'awarded', 'lost', 'withdrawn');

-- CreateEnum
CREATE TYPE "WaiverPriorityMode" AS ENUM ('reverseStandings', 'custom');

-- AlterEnum
ALTER TYPE "ContractSource" ADD VALUE 'waiverClaim';

-- AlterTable
ALTER TABLE "LeagueSettings" ADD COLUMN     "waiverOrder" INTEGER[],
ADD COLUMN     "waiverPeriodHours" INTEGER NOT NULL DEFAULT 48,
ADD COLUMN     "waiverPriority" "WaiverPriorityMode" NOT NULL DEFAULT 'reverseStandings';

-- AlterTable
ALTER TABLE "Waiver" ADD COLUMN     "birdYears" INTEGER,
ADD COLUMN     "claimedByTeamId" INTEGER,
ADD COLUMN     "clearsAt" TIMESTAMP(3),
ADD COLUMN     "contractId" INTEGER,
ADD COLUMN     "leaguePlayerId" INTEGER,
ADD COLUMN     "resolvedAt" TIMESTAMP(3),
ADD COLUMN     "slotType" "RosterSlotType",
ADD COLUMN     "status" "WaiverStatus" NOT NULL DEFAULT 'cleared';

-- CreateTable
CREATE TABLE "WaiverClaim" (
    "id" SERIAL NOT NULL,
    "leagueId" INTEGER NOT NULL,
    "waiverId" INTEGER NOT NULL,
    "teamId" INTEGER NOT NULL,
    "userId" INTEGER,
    "signedVia" "SignedVia" NOT NULL DEFAULT 'capSpace',
    "status" "WaiverClaimStatus" NOT NULL DEFAULT 'pending',
    "reason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "resolvedAt" TIMESTAMP(3),

    CONSTRAINT "WaiverClaim_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "WaiverClaim_leagueId_status_idx" ON "WaiverClaim"("leagueId", "status");

-- CreateIndex
CREATE INDEX "WaiverClaim_teamId_idx" ON "WaiverClaim"("teamId");

-- CreateIndex
CREATE UNIQUE INDEX "WaiverClaim_waiverId_teamId_key" ON "WaiverClaim"("waiverId", "teamId");

-- CreateIndex
CREATE INDEX "Waiver_status_clearsAt_idx" ON "Waiver"("status", "clearsAt");

-- AddForeignKey
ALTER TABLE "Waiver" ADD CONSTRAINT "Waiver_leaguePlayerId_fkey" FOREIGN KEY ("leaguePlayerId") REFERENCES "LeaguePlayer"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Waiver" ADD CONSTRAINT "Waiver_claimedByTeamId_fkey" FOREIGN KEY ("claimedByTeamId") REFERENCES "Team"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WaiverClaim" ADD CONSTRAINT "WaiverClaim_leagueId_fkey" FOREIGN KEY ("leagueId") REFERENCES "League"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WaiverClaim" ADD CONSTRAINT "WaiverClaim_waiverId_fkey" FOREIGN KEY ("waiverId") REFERENCES "Waiver"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WaiverClaim" ADD CONSTRAINT "WaiverClaim_teamId_fkey" FOREIGN KEY ("teamId") REFERENCES "Team"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WaiverClaim" ADD CONSTRAINT "WaiverClaim_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

