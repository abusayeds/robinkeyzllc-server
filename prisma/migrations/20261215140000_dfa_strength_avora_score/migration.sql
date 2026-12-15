-- V6: roster strength uses Avora scores. Old rows were ranks, so they are
-- cleared (the table is a daily cache, rebuilt on first use).
DELETE FROM "DfaTeamStrength";
ALTER TABLE "DfaTeamStrength" RENAME COLUMN "rosterAvgRank" TO "rosterAvgScore";
