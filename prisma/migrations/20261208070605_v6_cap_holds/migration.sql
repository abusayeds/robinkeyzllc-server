-- CreateEnum
CREATE TYPE "CapHoldRule" AS ENUM ('declinedOption', 'nonBirdMinimum', 'birdRookieScale', 'bird', 'earlyBird', 'nonBird', 'qualifyingOffer', 'entered', 'unknown');

-- CreateEnum
CREATE TYPE "CapHoldLimit" AS ENUM ('minimum', 'maximum');

-- DropIndex
DROP INDEX "LeaguePlayer_birdRightsTeamId_idx";

-- AlterTable
ALTER TABLE "CapHold" ADD COLUMN     "basis" TEXT,
ADD COLUMN     "limit" "CapHoldLimit",
ADD COLUMN     "percent" DOUBLE PRECISION,
ADD COLUMN     "previousSalary" INTEGER,
ADD COLUMN     "qualifyingOffer" INTEGER,
ADD COLUMN     "reSignCeiling" INTEGER,
ADD COLUMN     "rule" "CapHoldRule";

-- AlterTable
ALTER TABLE "Contract" ADD COLUMN     "declinedOptionAmount" INTEGER;

-- V6 (client notes page 6) — the minimum salary scale at the client's own
-- percentages, three decimals. His examples are worked from these: 1.485% of
-- a $150,000,000 cap is the $2,227,500 two-year minimum.
UPDATE "MinimumSalaryStep" SET "percentOfCap" = 0.823 WHERE "yearsOfService" = 0;
UPDATE "MinimumSalaryStep" SET "percentOfCap" = 1.325 WHERE "yearsOfService" = 1;
UPDATE "MinimumSalaryStep" SET "percentOfCap" = 1.485 WHERE "yearsOfService" = 2;
UPDATE "MinimumSalaryStep" SET "percentOfCap" = 1.538 WHERE "yearsOfService" = 3;
UPDATE "MinimumSalaryStep" SET "percentOfCap" = 1.592 WHERE "yearsOfService" = 4;
UPDATE "MinimumSalaryStep" SET "percentOfCap" = 1.725 WHERE "yearsOfService" = 5;
UPDATE "MinimumSalaryStep" SET "percentOfCap" = 1.859 WHERE "yearsOfService" = 6;
UPDATE "MinimumSalaryStep" SET "percentOfCap" = 1.992 WHERE "yearsOfService" = 7;
UPDATE "MinimumSalaryStep" SET "percentOfCap" = 2.126 WHERE "yearsOfService" = 8;
UPDATE "MinimumSalaryStep" SET "percentOfCap" = 2.136 WHERE "yearsOfService" = 9;
UPDATE "MinimumSalaryStep" SET "percentOfCap" = 2.350 WHERE "yearsOfService" = 10;
