-- V8 item 3: the existing "Contract Years Roll Over" rows become the keyed
-- date the rollover reads. One per league and season (the unique key).
UPDATE "LeagueCalendarEvent" e
SET "key" = 'contractRollover'
WHERE e."key" IS NULL
  AND e."title" = 'Contract Years Roll Over'
  AND e."id" = (
    SELECT MIN(x."id") FROM "LeagueCalendarEvent" x
    WHERE x."leagueId" = e."leagueId"
      AND x."season" = e."season"
      AND x."key" IS NULL
      AND x."title" = 'Contract Years Roll Over'
  )
  AND NOT EXISTS (
    SELECT 1 FROM "LeagueCalendarEvent" y
    WHERE y."leagueId" = e."leagueId"
      AND y."season" = e."season"
      AND y."key" = 'contractRollover'
  );
