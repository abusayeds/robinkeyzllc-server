-- CreateTable
CREATE TABLE "LeagueRollover" (
    "id" SERIAL NOT NULL,
    "leagueId" INTEGER NOT NULL,
    "fromSeasonStartYear" INTEGER NOT NULL,
    "toSeasonStartYear" INTEGER NOT NULL,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "birdYearsAt" TIMESTAMP(3),
    "finishedAt" TIMESTAMP(3),
    "error" TEXT,

    CONSTRAINT "LeagueRollover_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "LeagueRollover_leagueId_toSeasonStartYear_key" ON "LeagueRollover"("leagueId", "toSeasonStartYear");

-- AddForeignKey
ALTER TABLE "LeagueRollover" ADD CONSTRAINT "LeagueRollover_leagueId_fkey" FOREIGN KEY ("leagueId") REFERENCES "League"("id") ON DELETE CASCADE ON UPDATE CASCADE;

