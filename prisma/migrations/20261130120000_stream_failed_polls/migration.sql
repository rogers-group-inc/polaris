BEGIN;

-- Business rule 118(b): a stream that stops answering is counted in POLLS, not
-- minutes, so a threshold survives a cadence change. One counter per heavy
-- stream (+1 per failed attempt, 0 per success); hardware sensors and storage
-- get the attempt stamp / last error they lacked. Adding a column with a
-- constant default is metadata-only on PostgreSQL 11+ (no table rewrite).
ALTER TABLE "assets"
  ADD COLUMN "telemetryFailedPolls"  INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "systemInfoFailedPolls" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "lastSensorAttemptAt"   TIMESTAMP(3),
  ADD COLUMN "sensorFailedPolls"     INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "sensorLastError"       TEXT,
  ADD COLUMN "storageFailedPolls"    INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "storageLastError"      TEXT;

-- A run already open counts as one failed poll: how many attempts it held was
-- never recorded, and one is the figure that cannot fire early.
UPDATE "assets" SET "telemetryFailedPolls"  = 1 WHERE "telemetryFailingSince"  IS NOT NULL;
UPDATE "assets" SET "systemInfoFailedPolls" = 1 WHERE "systemInfoFailingSince" IS NOT NULL;

-- The minutes fields are retired. An automation condition on one is rewritten
-- to the polls field at that stream's DEFAULT cadence (CPU / memory 60 s,
-- system info 600 s), rounded up — so "> 0" (failing at all) stays "> 0" and
-- any positive threshold becomes at least one poll — wherever it sits in the
-- trigger tree or a custom reset condition. CREATE OR REPLACE: pg_temp lives
-- for the session, and `prisma migrate deploy` runs every pending migration in
-- one session.
CREATE OR REPLACE FUNCTION pg_temp.polaris_failed_polls_rewrite(j jsonb) RETURNS jsonb
LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE
  k text;
  v jsonb;
  out jsonb;
  minutes numeric;
  per_poll numeric;
  new_field text;
BEGIN
  IF j IS NULL THEN
    RETURN NULL;
  ELSIF jsonb_typeof(j) = 'array' THEN
    SELECT COALESCE(jsonb_agg(pg_temp.polaris_failed_polls_rewrite(e) ORDER BY i), '[]'::jsonb)
      INTO out FROM jsonb_array_elements(j) WITH ORDINALITY AS t(e, i);
    RETURN out;
  ELSIF jsonb_typeof(j) <> 'object' THEN
    RETURN j;
  END IF;

  out := '{}'::jsonb;
  FOR k, v IN SELECT * FROM jsonb_each(j) LOOP
    out := out || jsonb_build_object(k, pg_temp.polaris_failed_polls_rewrite(v));
  END LOOP;

  IF out ->> 'type' = 'asset_state' AND out ->> 'field' IN ('telemetryFailingMinutes', 'systemInfoFailingMinutes') THEN
    IF out ->> 'field' = 'telemetryFailingMinutes' THEN
      new_field := 'telemetryFailedPolls'; per_poll := 1;
    ELSE
      new_field := 'systemInfoFailedPolls'; per_poll := 10;
    END IF;
    out := jsonb_set(out, '{field}', to_jsonb(new_field));
    IF jsonb_typeof(out -> 'value') = 'number'
       OR (jsonb_typeof(out -> 'value') = 'string' AND out ->> 'value' ~ '^\s*[0-9]+(\.[0-9]+)?\s*$') THEN
      minutes := trim(out ->> 'value')::numeric;
      out := jsonb_set(out, '{value}', to_jsonb(ceil(minutes / per_poll)::int));
    END IF;
  END IF;
  RETURN out;
END;
$$;

UPDATE "notification_rules"
   SET "trigger" = pg_temp.polaris_failed_polls_rewrite("trigger")
 WHERE "trigger"::text LIKE '%FailingMinutes%';

UPDATE "notification_rules"
   SET "reset" = pg_temp.polaris_failed_polls_rewrite("reset")
 WHERE "reset" IS NOT NULL AND "reset"::text LIKE '%FailingMinutes%';

DROP FUNCTION pg_temp.polaris_failed_polls_rewrite(jsonb);

COMMIT;
