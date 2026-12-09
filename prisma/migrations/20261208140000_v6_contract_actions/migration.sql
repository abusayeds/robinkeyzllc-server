-- CreateEnum
CREATE TYPE "OptionDecision" AS ENUM ('exercised', 'declined');

-- CreateEnum
CREATE TYPE "QualifyingOfferStatus" AS ENUM ('extended', 'withdrawn', 'accepted');

-- CreateEnum
CREATE TYPE "OfferSheetDecision" AS ENUM ('matched', 'declined', 'lapsed');

-- AlterEnum
ALTER TYPE "FreeAgencyOfferStatus" ADD VALUE 'awaitingMatch';

-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.


ALTER TYPE "SignedVia" ADD VALUE 'rookieScale';
ALTER TYPE "SignedVia" ADD VALUE 'secondRoundPickException';

-- AlterTable
ALTER TABLE "Contract" ADD COLUMN     "draftPick" INTEGER,
ADD COLUMN     "draftRound" INTEGER,
ADD COLUMN     "qualifyingOfferAmount" INTEGER,
ADD COLUMN     "qualifyingOfferAt" TIMESTAMP(3),
ADD COLUMN     "qualifyingOfferStatus" "QualifyingOfferStatus";

-- AlterTable
ALTER TABLE "ContractYear" ADD COLUMN     "optionAutoDecided" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "optionDecidedAt" TIMESTAMP(3),
ADD COLUMN     "optionDecision" "OptionDecision";

-- AlterTable
ALTER TABLE "FreeAgencyOffer" ADD COLUMN     "isOfferSheet" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "matchDeadline" TIMESTAMP(3),
ADD COLUMN     "matchDecision" "OfferSheetDecision",
ADD COLUMN     "matchTeamId" INTEGER,
ADD COLUMN     "sheetSignedAt" TIMESTAMP(3);

