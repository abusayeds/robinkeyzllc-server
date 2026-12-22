-- CreateEnum
CREATE TYPE "PickFreezeReason" AS ENUM ('secondApron', 'repeatTaxpayer');

-- AlterTable
ALTER TABLE "DraftPick" ADD COLUMN     "frozenReason" "PickFreezeReason";

