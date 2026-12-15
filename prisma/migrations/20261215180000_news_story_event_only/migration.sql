-- V6 (App fixes, News item 4): a waiver story states the event and its
-- contract terms only. Old posts explained the waiver period and what a
-- claim would clear; trim that from them.
UPDATE "LeagueNewsItem"
SET "payload" = jsonb_set(
  "payload"::jsonb,
  '{summary}',
  to_jsonb(
    replace(
      replace(
        regexp_replace("payload"->>'summary', '\s*On waivers for .*$', ''),
        'Nothing was guaranteed, so no dead money is carried.', 'No guaranteed money remained.'),
      'Dead money across', 'Owed across')
  )
)
WHERE "type" = 'waiver' AND "payload"->>'summary' IS NOT NULL;
