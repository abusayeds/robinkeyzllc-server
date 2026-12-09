-- AlterTable
ALTER TABLE "PlayerAgentSettings" ADD COLUMN     "tuning" JSONB NOT NULL DEFAULT '{}';

-- CreateTable
CREATE TABLE "DfaNoticeSent" (
    "id" SERIAL NOT NULL,
    "leagueId" INTEGER NOT NULL,
    "key" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "DfaNoticeSent_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "DfaNoticeSent_leagueId_key_key" ON "DfaNoticeSent"("leagueId", "key");
