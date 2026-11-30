BEGIN;

-- Business rule 118(b): on a "failed polls in a row" condition the builder's
-- "Sustained for (polls)" box IS the count, stored on the condition as
-- `>= N` with no hold on top (the device's own counter is the run). A rule
-- saved with a hold stacked on such a condition is folded: every failed-polls
-- condition takes the hold as its count, and the hold is cleared — the number
-- the operator typed in the box is the one that now governs. A rule with no
-- hold keeps its count. CREATE OR REPLACE: pg_temp lives for the session, and
-- `prisma migrate deploy` runs every pending migration in one session.
CREATE OR REPLACE FUNCTION pg_temp.polaris_failed_polls_fold(j jsonb, n int) RETURNS jsonb
LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE
  k text;
  v jsonb;
  out jsonb;
BEGIN
  IF j IS NULL THEN
    RETURN NULL;
  ELSIF jsonb_typeof(j) = 'array' THEN
    SELECT COALESCE(jsonb_agg(pg_temp.polaris_failed_polls_fold(e, n) ORDER BY i), '[]'::jsonb)
      INTO out FROM jsonb_array_elements(j) WITH ORDINALITY AS t(e, i);
    RETURN out;
  ELSIF jsonb_typeof(j) <> 'object' THEN
    RETURN j;
  END IF;

  out := '{}'::jsonb;
  FOR k, v IN SELECT * FROM jsonb_each(j) LOOP
    out := out || jsonb_build_object(k, pg_temp.polaris_failed_polls_fold(v, n));
  END LOOP;

  IF out ->> 'type' = 'asset_state'
     AND out ->> 'field' IN ('telemetryFailedPolls', 'systemInfoFailedPolls', 'sensorFailedPolls', 'storageFailedPolls') THEN
    out := jsonb_set(jsonb_set(out, '{operator}', '">="'::jsonb), '{value}', to_jsonb(n));
  END IF;
  RETURN out;
END;
$$;

UPDATE "notification_rules"
   SET "trigger" = (pg_temp.polaris_failed_polls_fold("trigger", ("trigger" ->> 'forPolls')::numeric::int)
                     - 'forPolls') || '{"forDurationSec": 0}'::jsonb
 WHERE "trigger"::text LIKE '%FailedPolls%'
   AND jsonb_typeof("trigger" -> 'forPolls') = 'number'
   AND ("trigger" ->> 'forPolls')::numeric >= 1;

DROP FUNCTION pg_temp.polaris_failed_polls_fold(jsonb, int);

COMMIT;
