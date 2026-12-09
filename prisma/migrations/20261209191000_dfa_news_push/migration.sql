-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.


ALTER TYPE "NewsItemSource" ADD VALUE 'dfaOffer';
ALTER TYPE "NewsItemSource" ADD VALUE 'dfaLeak';
ALTER TYPE "NewsItemSource" ADD VALUE 'dfaMarket';

-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.


ALTER TYPE "NewsItemType" ADD VALUE 'leak';
ALTER TYPE "NewsItemType" ADD VALUE 'market';

-- AlterTable
ALTER TABLE "Notification" ADD COLUMN     "pushedAt" TIMESTAMP(3);

-- CreateIndex
CREATE INDEX "Notification_pushedAt_type_idx" ON "Notification"("pushedAt", "type");
