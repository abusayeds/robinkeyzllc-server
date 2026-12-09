-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.


ALTER TYPE "SignedVia" ADD VALUE 'birdRights';
ALTER TYPE "SignedVia" ADD VALUE 'nonBird';
ALTER TYPE "SignedVia" ADD VALUE 'veteranMinimum';
ALTER TYPE "SignedVia" ADD VALUE 'signAndTrade';

-- AlterTable
ALTER TABLE "DfaMarket" ADD COLUMN     "startedLate" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "DfaOffer" ADD COLUMN     "guaranteedAmounts" INTEGER[];
