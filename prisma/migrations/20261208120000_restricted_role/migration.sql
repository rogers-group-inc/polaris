BEGIN;

-- Business rule 214: the built-in `restricted` role. Every function key at
-- `none`, protected (cannot be edited, renamed or deleted), and the role a
-- user is created on when they sign in for the first time through SSO / LDAP /
-- Entra App Proxy and no group mapping resolves a role for them. It replaces
-- `readonly` as that fallback: a stranger the IdP lets through should see
-- nothing until an administrator decides what they are for.
--
-- The matrix is stored EMPTY on purpose. normalizePermissions reads a missing
-- key as `none`, so a function key added later is `none` here without a
-- migration having to remember this role. The flip side: a future migration
-- that seeds a new key onto EVERY role must skip this one (rule 214).

-- An operator may already have a custom role called "restricted" (any case).
-- The name is reserved from now on, so that role steps aside under a
-- distinct name — its users and tokens keep it, nothing about its matrix
-- changes — and the rename is recorded.
WITH renamed AS (
  UPDATE "roles"
     SET "name" = 'restricted-' || left("id", 8),
         "updatedAt" = CURRENT_TIMESTAMP
   WHERE lower("name") = 'restricted'
     AND NOT "is_built_in"
  RETURNING "id", "name"
)
INSERT INTO "events" ("id", "timestamp", "level", "levelRank", "action", "resourceType", "resourceId", "resourceName", "actor", "message", "details")
SELECT gen_random_uuid()::text,
       CURRENT_TIMESTAMP,
       'warning',
       1,
       'role.renamed',
       'role',
       r."id",
       r."name",
       'system:migration',
       'Custom role "restricted" renamed to "' || r."name" || '": the name now belongs to the built-in Restricted role. Its users, tokens and permissions are unchanged.',
       jsonb_build_object('from', 'restricted', 'to', r."name")
  FROM renamed r;

INSERT INTO "roles" ("id", "name", "description", "permissions", "color", "is_built_in", "is_protected", "updatedAt")
VALUES (
  gen_random_uuid()::text,
  'restricted',
  'No access to anything. New SSO / LDAP users land here until an administrator assigns a role. Locked — cannot be edited or deleted.',
  '{}'::jsonb,
  '#8d6e63',
  true,
  true,
  CURRENT_TIMESTAMP
)
ON CONFLICT ("name") DO NOTHING;

COMMIT;
