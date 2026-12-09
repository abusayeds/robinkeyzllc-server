-- CreateEnum
CREATE TYPE "RankingType" AS ENUM ('final', 'current');

-- CreateTable
CREATE TABLE "RankingImport" (
    "id" SERIAL NOT NULL,
    "seasonStartYear" INTEGER NOT NULL,
    "type" "RankingType" NOT NULL,
    "filename" TEXT,
    "rowCount" INTEGER NOT NULL DEFAULT 0,
    "skippedCount" INTEGER NOT NULL DEFAULT 0,
    "importedById" INTEGER,
    "importedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "RankingImport_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PlayerRanking" (
    "id" SERIAL NOT NULL,
    "importId" INTEGER NOT NULL,
    "playerId" INTEGER NOT NULL,
    "rank" INTEGER NOT NULL,
    "sourceName" TEXT NOT NULL,

    CONSTRAINT "PlayerRanking_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PlayerAgentSettings" (
    "id" INTEGER NOT NULL DEFAULT 1,
    "dailyDropPct" DOUBLE PRECISION NOT NULL DEFAULT 5,
    "rfaDailyDropPct" DOUBLE PRECISION NOT NULL DEFAULT 3,
    "defaultRankTable" JSONB NOT NULL,
    "updatedById" INTEGER,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PlayerAgentSettings_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "RankingImport_seasonStartYear_type_importedAt_idx" ON "RankingImport"("seasonStartYear", "type", "importedAt");

-- CreateIndex
CREATE INDEX "PlayerRanking_playerId_idx" ON "PlayerRanking"("playerId");

-- CreateIndex
CREATE UNIQUE INDEX "PlayerRanking_importId_playerId_key" ON "PlayerRanking"("importId", "playerId");

-- AddForeignKey
ALTER TABLE "RankingImport" ADD CONSTRAINT "RankingImport_importedById_fkey" FOREIGN KEY ("importedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PlayerRanking" ADD CONSTRAINT "PlayerRanking_importId_fkey" FOREIGN KEY ("importId") REFERENCES "RankingImport"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PlayerRanking" ADD CONSTRAINT "PlayerRanking_playerId_fkey" FOREIGN KEY ("playerId") REFERENCES "Player"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PlayerAgentSettings" ADD CONSTRAINT "PlayerAgentSettings_updatedById_fkey" FOREIGN KEY ("updatedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;


-- The one settings row, with the client's starting values (answers 3 and 4,
-- 8 Dec 2026). The Super Admin tunes them from here.
INSERT INTO "PlayerAgentSettings" ("id", "dailyDropPct", "rfaDailyDropPct", "defaultRankTable", "updatedAt")
VALUES (1, 5, 3, '[
  {"fromRank": 1,   "toRank": 15,   "value": "max"},
  {"fromRank": 16,  "toRank": 30,   "value": 25},
  {"fromRank": 31,  "toRank": 50,   "value": 20},
  {"fromRank": 51,  "toRank": 75,   "value": 15},
  {"fromRank": 76,  "toRank": 100,  "value": 11},
  {"fromRank": 101, "toRank": 150,  "value": 8},
  {"fromRank": 151, "toRank": 200,  "value": 5},
  {"fromRank": 201, "toRank": 250,  "value": 3},
  {"fromRank": 251, "toRank": null, "value": "minimum"}
]'::jsonb, CURRENT_TIMESTAMP)
ON CONFLICT ("id") DO NOTHING;
