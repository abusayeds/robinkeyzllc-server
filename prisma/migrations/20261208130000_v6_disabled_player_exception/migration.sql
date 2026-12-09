-- CreateEnum
CREATE TYPE "DpeStatus" AS ENUM ('pending', 'approved', 'denied');

-- CreateTable
CREATE TABLE "DisabledPlayerException" (
    "id" SERIAL NOT NULL,
    "leagueId" INTEGER NOT NULL,
    "teamId" INTEGER NOT NULL,
    "leaguePlayerId" INTEGER NOT NULL,
    "seasonStartYear" INTEGER NOT NULL,
    "injuryDetails" TEXT NOT NULL,
    "injuryDate" DATE NOT NULL,
    "playerSalary" INTEGER NOT NULL,
    "amount" INTEGER NOT NULL,
    "status" "DpeStatus" NOT NULL DEFAULT 'pending',
    "requestedById" INTEGER NOT NULL,
    "note" TEXT,
    "decidedById" INTEGER,
    "decidedAt" TIMESTAMP(3),
    "expiresAt" TIMESTAMP(3),
    "usedAt" TIMESTAMP(3),
    "usedContractId" INTEGER,
    "usedFor" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "DisabledPlayerException_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "DisabledPlayerException_leagueId_status_idx" ON "DisabledPlayerException"("leagueId", "status");

-- CreateIndex
CREATE INDEX "DisabledPlayerException_teamId_seasonStartYear_idx" ON "DisabledPlayerException"("teamId", "seasonStartYear");

-- CreateIndex
CREATE INDEX "DisabledPlayerException_leaguePlayerId_idx" ON "DisabledPlayerException"("leaguePlayerId");

-- AddForeignKey
ALTER TABLE "DisabledPlayerException" ADD CONSTRAINT "DisabledPlayerException_leagueId_fkey" FOREIGN KEY ("leagueId") REFERENCES "League"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DisabledPlayerException" ADD CONSTRAINT "DisabledPlayerException_teamId_fkey" FOREIGN KEY ("teamId") REFERENCES "Team"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DisabledPlayerException" ADD CONSTRAINT "DisabledPlayerException_leaguePlayerId_fkey" FOREIGN KEY ("leaguePlayerId") REFERENCES "LeaguePlayer"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DisabledPlayerException" ADD CONSTRAINT "DisabledPlayerException_requestedById_fkey" FOREIGN KEY ("requestedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DisabledPlayerException" ADD CONSTRAINT "DisabledPlayerException_decidedById_fkey" FOREIGN KEY ("decidedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

