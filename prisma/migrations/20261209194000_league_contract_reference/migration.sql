-- CreateTable
CREATE TABLE "LeagueContractReference" (
    "id" SERIAL NOT NULL,
    "leagueId" INTEGER NOT NULL,
    "playerId" INTEGER NOT NULL,
    "seasonStartYear" INTEGER NOT NULL,
    "salary" INTEGER NOT NULL,
    "optionType" "ContractOptionType",
    "guaranteeType" "GuaranteeType" NOT NULL DEFAULT 'full',
    "guaranteedAmount" INTEGER,
    "endSeasonStartYear" INTEGER,
    "copiedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "LeagueContractReference_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "LeagueContractReference_leagueId_seasonStartYear_idx" ON "LeagueContractReference"("leagueId", "seasonStartYear");

-- CreateIndex
CREATE UNIQUE INDEX "LeagueContractReference_leagueId_playerId_seasonStartYear_key" ON "LeagueContractReference"("leagueId", "playerId", "seasonStartYear");

-- AddForeignKey
ALTER TABLE "LeagueContractReference" ADD CONSTRAINT "LeagueContractReference_leagueId_fkey" FOREIGN KEY ("leagueId") REFERENCES "League"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LeagueContractReference" ADD CONSTRAINT "LeagueContractReference_playerId_fkey" FOREIGN KEY ("playerId") REFERENCES "Player"("id") ON DELETE CASCADE ON UPDATE CASCADE;

