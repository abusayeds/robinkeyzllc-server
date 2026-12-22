-- AlterTable
ALTER TABLE "DraftPick" ADD COLUMN     "convertSecondRounds" INTEGER,
ADD COLUMN     "conveysAfterPickId" INTEGER,
ADD COLUMN     "rolloverTopN" INTEGER;

-- AlterTable
ALTER TABLE "TradeAsset" ADD COLUMN     "convertSecondRounds" INTEGER,
ADD COLUMN     "conveysAfterPickId" INTEGER,
ADD COLUMN     "rolloverTopN" INTEGER;

-- AddForeignKey
ALTER TABLE "DraftPick" ADD CONSTRAINT "DraftPick_conveysAfterPickId_fkey" FOREIGN KEY ("conveysAfterPickId") REFERENCES "DraftPick"("id") ON DELETE SET NULL ON UPDATE CASCADE;

