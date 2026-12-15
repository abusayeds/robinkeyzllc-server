-- AlterTable
ALTER TABLE "Notification" ADD COLUMN     "newsOnly" BOOLEAN NOT NULL DEFAULT false;

-- CreateIndex
CREATE INDEX "Notification_userId_newsOnly_readAt_idx" ON "Notification"("userId", "newsOnly", "readAt");


-- Backfill: league news already sent stays out of the panel.
UPDATE "Notification" SET "newsOnly" = true
WHERE "title" = '🚨 BREAKING NEWS'
   OR ("type" = 'freeAgency' AND (
        "title" IN ('Moratorium open', 'Free agency is open', 'In-season free agency',
                    'Free agency closed', 'Free agency paused', 'Free agency resumed',
                    'Back on the market', 'Market temperature')
        OR "title" LIKE 'Tomorrow: %' OR "title" LIKE 'In 7 days: %'));

-- Old free agency links pointed at routes that don't exist.
UPDATE "Notification" SET "link" = '/league/free-agency?tab=accepted' WHERE "link" = '/free-agency/accepted';
UPDATE "Notification" SET "link" = '/league/free-agency?tab=groups' WHERE "link" = '/free-agency/groups';
UPDATE "Notification" SET "link" = '/league/free-agency?tab=my-offers' WHERE "link" = '/free-agency/offer-sheets';
UPDATE "Notification" SET "link" = CASE WHEN "newsOnly" THEN '/league/free-agency' ELSE '/league/free-agency?tab=my-offers' END WHERE "link" = '/free-agency';
