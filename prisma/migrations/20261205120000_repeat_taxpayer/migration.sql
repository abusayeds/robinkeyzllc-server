-- CreateEnum
CREATE TYPE "TaxSeasonStatus" AS ENUM ('under', 'overTax', 'overSecondApron');

-- CreateEnum
CREATE TYPE "TaxSeasonSource" AS ENUM ('taxDay', 'commissioner');

-- CreateEnum
CREATE TYPE "DeadMoneyKind" AS ENUM ('waiver', 'repeaterCharge');

-- AlterEnum
ALTER TYPE "NewsItemSource" ADD VALUE 'taxHistoryOverride';

-- AlterEnum
ALTER TYPE "NewsItemType" ADD VALUE 'taxHistory';


-- AlterTable
ALTER TABLE "DeadMoney" ADD COLUMN     "kind" "DeadMoneyKind" NOT NULL DEFAULT 'waiver',
ALTER COLUMN "playerId" DROP NOT NULL;

-- AlterTable
ALTER TABLE "LeagueSettings" ADD COLUMN     "importDeadline" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "TeamTaxSeason" (
    "id" SERIAL NOT NULL,
    "leagueId" INTEGER NOT NULL,
    "teamId" INTEGER NOT NULL,
    "seasonStartYear" INTEGER NOT NULL,
    "status" "TaxSeasonStatus" NOT NULL,
    "source" "TaxSeasonSource" NOT NULL,
    "teamSalary" INTEGER,
    "updatedById" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "TeamTaxSeason_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "TaxHistoryOverride" (
    "id" SERIAL NOT NULL,
    "leagueId" INTEGER NOT NULL,
    "teamId" INTEGER NOT NULL,
    "seasonStartYear" INTEGER NOT NULL,
    "fromStatus" "TaxSeasonStatus",
    "toStatus" "TaxSeasonStatus",
    "changedById" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "TaxHistoryOverride_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "TeamTaxSeason_leagueId_seasonStartYear_idx" ON "TeamTaxSeason"("leagueId", "seasonStartYear");

-- CreateIndex
CREATE UNIQUE INDEX "TeamTaxSeason_teamId_seasonStartYear_key" ON "TeamTaxSeason"("teamId", "seasonStartYear");

-- CreateIndex
CREATE INDEX "TaxHistoryOverride_leagueId_createdAt_idx" ON "TaxHistoryOverride"("leagueId", "createdAt");

-- AddForeignKey
ALTER TABLE "TeamTaxSeason" ADD CONSTRAINT "TeamTaxSeason_leagueId_fkey" FOREIGN KEY ("leagueId") REFERENCES "League"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TeamTaxSeason" ADD CONSTRAINT "TeamTaxSeason_teamId_fkey" FOREIGN KEY ("teamId") REFERENCES "Team"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TaxHistoryOverride" ADD CONSTRAINT "TaxHistoryOverride_leagueId_fkey" FOREIGN KEY ("leagueId") REFERENCES "League"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TaxHistoryOverride" ADD CONSTRAINT "TaxHistoryOverride_teamId_fkey" FOREIGN KEY ("teamId") REFERENCES "Team"("id") ON DELETE CASCADE ON UPDATE CASCADE;

