-- AlterTable
ALTER TABLE "LeagueDraft" ADD COLUMN     "contractsSyncedAt" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "DraftTeamPreference" (
    "id" SERIAL NOT NULL,
    "draftId" INTEGER NOT NULL,
    "teamId" INTEGER NOT NULL,
    "autoPick" BOOLEAN NOT NULL DEFAULT false,
    "queue" INTEGER[] DEFAULT ARRAY[]::INTEGER[],
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "DraftTeamPreference_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "DraftTeamPreference_draftId_teamId_key" ON "DraftTeamPreference"("draftId", "teamId");

-- AddForeignKey
ALTER TABLE "DraftTeamPreference" ADD CONSTRAINT "DraftTeamPreference_draftId_fkey" FOREIGN KEY ("draftId") REFERENCES "LeagueDraft"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DraftTeamPreference" ADD CONSTRAINT "DraftTeamPreference_teamId_fkey" FOREIGN KEY ("teamId") REFERENCES "Team"("id") ON DELETE CASCADE ON UPDATE CASCADE;

