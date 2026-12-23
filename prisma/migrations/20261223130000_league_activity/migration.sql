-- CreateEnum
CREATE TYPE "LeagueActivityKind" AS ENUM ('capReset', 'pickFreeze', 'pickUnfreeze');

-- AlterEnum
ALTER TYPE "NewsItemSource" ADD VALUE 'leagueActivity';

-- AlterEnum
ALTER TYPE "NewsItemType" ADD VALUE 'commissioner';

-- CreateTable
CREATE TABLE "LeagueActivity" (
    "id" SERIAL NOT NULL,
    "leagueId" INTEGER NOT NULL,
    "kind" "LeagueActivityKind" NOT NULL,
    "summary" TEXT NOT NULL,
    "createdById" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "LeagueActivity_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "LeagueActivity_leagueId_createdAt_idx" ON "LeagueActivity"("leagueId", "createdAt");

-- AddForeignKey
ALTER TABLE "LeagueActivity" ADD CONSTRAINT "LeagueActivity_leagueId_fkey" FOREIGN KEY ("leagueId") REFERENCES "League"("id") ON DELETE CASCADE ON UPDATE CASCADE;

