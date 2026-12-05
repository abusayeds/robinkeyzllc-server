-- V5 — the Average Player Salary moves from a Super Admin figure to one each
-- league works out from its own contracts.

-- CreateEnum
CREATE TYPE "AverageSalaryMethod" AS ENUM ('firstSeason', 'rollover');

-- AlterTable: no longer entered by the Super Admin.
ALTER TABLE "CapYear" DROP COLUMN "averagePlayerSalary";

-- CreateTable
CREATE TABLE "LeagueAverageSalary" (
    "id" SERIAL NOT NULL,
    "leagueId" INTEGER NOT NULL,
    "seasonStartYear" INTEGER NOT NULL,
    "method" "AverageSalaryMethod" NOT NULL,
    "sourceSeasonStartYear" INTEGER NOT NULL,
    "totalSalaries" BIGINT NOT NULL,
    "teamCount" INTEGER NOT NULL,
    "average" INTEGER NOT NULL,
    "estimatedAverage" INTEGER NOT NULL,
    "fromNbaSalaries" BOOLEAN NOT NULL DEFAULT false,
    "lockedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "LeagueAverageSalary_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "LeagueAverageSalary_leagueId_seasonStartYear_key" ON "LeagueAverageSalary"("leagueId", "seasonStartYear");

-- AddForeignKey
ALTER TABLE "LeagueAverageSalary" ADD CONSTRAINT "LeagueAverageSalary_leagueId_fkey" FOREIGN KEY ("leagueId") REFERENCES "League"("id") ON DELETE CASCADE ON UPDATE CASCADE;
