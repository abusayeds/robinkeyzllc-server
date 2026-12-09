-- Dynamic Free Agency (spec §17): calendar changes for leagues that already
-- have a calendar.

-- The compliance deadline and the start of the fantasy playoffs become dates
-- the rules read. Keyed in place, so the rule-date reader doesn't add a
-- second copy of each.
UPDATE "LeagueCalendarEvent" SET "key" = 'complianceDeadline'
WHERE "key" IS NULL AND "title" = 'Final Roster / Cap Compliance Deadline'
  AND NOT EXISTS (
    SELECT 1 FROM "LeagueCalendarEvent" e2
    WHERE e2."leagueId" = "LeagueCalendarEvent"."leagueId"
      AND e2."season" = "LeagueCalendarEvent"."season"
      AND e2."key" = 'complianceDeadline');

UPDATE "LeagueCalendarEvent" SET "key" = 'playoffsStart'
WHERE "key" IS NULL AND "title" = 'Fantasy Playoffs Begin'
  AND NOT EXISTS (
    SELECT 1 FROM "LeagueCalendarEvent" e2
    WHERE e2."leagueId" = "LeagueCalendarEvent"."leagueId"
      AND e2."season" = "LeagueCalendarEvent"."season"
      AND e2."key" = 'playoffsStart');

-- The moratorium opens 72 hours before free agency (Jul 16 by default).
-- Only rows still on the old default dates move; a date the commissioner
-- changed stays his.
UPDATE "LeagueCalendarEvent"
SET "title" = 'Moratorium Opens',
    "startDate" = "startDate" - INTERVAL '1 day',
    "description" = '72 hours before free agency opens (the commissioner can set 48). Every team can send offers and players counter, but no deal can be agreed. Market temperature is applied to asks.'
WHERE "key" = 'freeAgencyMoratorium'
  AND EXTRACT(MONTH FROM "startDate") = 7 AND EXTRACT(DAY FROM "startDate") = 17;

-- Issuing a qualifying offer is final: no withdrawal deadline.
DELETE FROM "LeagueCalendarEvent" WHERE "key" = 'qualifyingOfferWithdrawDeadline';

UPDATE "LeagueCalendarEvent"
SET "description" = 'Veteran extensions follow the NBA timing rule: a player with 2+ years left can extend only in the offseason, through today; a player in his final contract year can extend any time until the new league year.'
WHERE "key" = 'veteranExtensionDeadline';
