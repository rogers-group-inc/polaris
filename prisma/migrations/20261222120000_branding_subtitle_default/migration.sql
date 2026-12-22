BEGIN;

-- The default product subtitle becomes "Monitoring and Asset Management"
-- (Polaris leads with monitoring). An install that still shows the old
-- default takes the new one; a subtitle the operator changed is left alone.

UPDATE "settings"
SET "value" = jsonb_set("value"::jsonb, '{subtitle}', '"Monitoring and Asset Management"'),
    "updatedAt" = CURRENT_TIMESTAMP
WHERE "key" = 'branding'
  AND "value"::jsonb ->> 'subtitle' = 'Network Management Tool';

COMMIT;
