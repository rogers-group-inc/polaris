BEGIN;

-- Business rule 207(a): the install's default administrator keeps the built-in
-- admin role and cannot be deleted; it can only be disabled.
--
-- New installs mark it at creation (the first-run wizard, or the scripted-install
-- bootstrap of rule 207). An existing install is backfilled only where the
-- account is unambiguous: a LOCAL account named "admin" that holds the built-in
-- admin role. Any other install starts with no default admin, which is exactly
-- the pre-rule behaviour.

ALTER TABLE "users" ADD COLUMN "is_default_admin" BOOLEAN NOT NULL DEFAULT false;

UPDATE "users" u
SET "is_default_admin" = true
FROM "roles" r
WHERE u."role_id" = r."id"
  AND r."name" = 'admin'
  AND u."username" = 'admin'
  AND u."auth_provider" = 'local';

COMMIT;
