BEGIN;

-- Business rule 212(c): who approves registered devices is a LIST (the
-- `deviceApprovers` setting, edited in Users > Settings > Device Registration),
-- not the `devices` function key 212(b) added. The list is administrators
-- (optional) plus roles, user tags and named accounts.
--
-- Nobody loses what they could already do: the list starts as administrators
-- plus every role that held devices=write. Then the key is stripped from every
-- stored matrix in the same transaction that read it (the key-removal rule,
-- polaris-change-impact > dynamic-roles-permission-matrix). `updatedAt` is
-- bumped so live sessions drop the stale key on their next request.

INSERT INTO "settings" ("key", "value", "updatedAt")
SELECT 'deviceApprovers',
       jsonb_build_object(
         'admins', true,
         'roleIds', COALESCE(
           (SELECT jsonb_agg("id" ORDER BY "name")
              FROM "roles"
             WHERE "permissions" ->> 'devices' = 'write'),
           '[]'::jsonb),
         'tags', '[]'::jsonb,
         'userIds', '[]'::jsonb),
       CURRENT_TIMESTAMP
WHERE NOT EXISTS (SELECT 1 FROM "settings" WHERE "key" = 'deviceApprovers');

UPDATE "roles"
   SET "permissions" = "permissions" - 'devices',
       "updatedAt" = CURRENT_TIMESTAMP
 WHERE "permissions" ? 'devices';

COMMIT;
