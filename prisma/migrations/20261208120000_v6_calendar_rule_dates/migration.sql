-- CreateEnum
CREATE TYPE "CalendarKey" AS ENUM ('leagueYearStart', 'ownFreeAgentNegotiations', 'teamOptionDeadline', 'draftDay', 'qualifyingOfferDeadline', 'freeAgencyMoratorium', 'freeAgencyStart', 'qualifyingOfferWithdrawDeadline', 'veteranExtensionDeadline', 'rookieExtensionDeadline', 'regularSeasonStart', 'rookieOptionDeadline', 'newSigningTradeDate', 'dpeApplicationDeadline', 'tradeDeadline', 'dpeUseDeadline', 'regularSeasonEnd', 'finalsEnd');

-- AlterTable
ALTER TABLE "LeagueCalendarEvent" ADD COLUMN     "key" "CalendarKey";

-- V6: key the dates the contract rules read on every existing calendar, by
-- the template title they were created with. Only the first row of a title
-- in a season is keyed, so a duplicated row cannot break the unique index.
-- Dates the calendar never had are added by the server the first time a
-- season's rule dates are read.
UPDATE "LeagueCalendarEvent" e
SET "key" = m.key::"CalendarKey"
FROM (VALUES
  ('Start of New League Year', 'leagueYearStart'),
  ('Negotiations With Own Free Agents Begin', 'ownFreeAgentNegotiations'),
  ('Player & Team Option Deadline', 'teamOptionDeadline'),
  ('Fantasy Rookie Draft Begins', 'draftDay'),
  ('Qualifying Offer Deadline', 'qualifyingOfferDeadline'),
  ('Fantasy Free Agency Begins', 'freeAgencyStart'),
  ('Veteran Contract Extension Deadline', 'veteranExtensionDeadline'),
  ('Rookie Scale Extension Deadline', 'rookieExtensionDeadline'),
  ('Start of Regular Season', 'regularSeasonStart'),
  ('Trade Eligibility Date', 'newSigningTradeDate'),
  ('Fantasy Trade Deadline', 'tradeDeadline'),
  ('End of Fantasy Playoffs / Season', 'finalsEnd')
) AS m(title, key)
WHERE e.title = m.title
  AND e.id = (
    SELECT MIN(f.id) FROM "LeagueCalendarEvent" f
    WHERE f."leagueId" = e."leagueId" AND f.season = e.season AND f.title = e.title
  );

-- CreateIndex
CREATE UNIQUE INDEX "LeagueCalendarEvent_leagueId_season_key_key" ON "LeagueCalendarEvent"("leagueId", "season", "key");
