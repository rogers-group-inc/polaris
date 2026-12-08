BEGIN;

-- Business rule 212(b): the registered-device gate. Adds the renewal,
-- approval and revocation columns to user_devices, the one-time enrollment
-- codes, and the `devices` function key.
--
-- EXISTING ROWS ARE GRANDFATHERED (owner decision 2026-12-08). Every browser
-- rule 212 has recorded stays "active", so switching POLARIS_DEVICE_GATE on
-- locks out nobody who used Polaris recently. Each row's current token is
-- treated as issued when the browser was last seen, so a browser idle for a
-- whole lifetime (90 days, the default) is already expired and must register
-- again. The lifetime is an environment value; 90 days is the default it
-- carries, and renewal re-stamps the expiry from the live setting.

ALTER TABLE "user_devices"
  ADD COLUMN "previous_token_hashes" JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN "token_issued_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  ADD COLUMN "current_token_seen_at" TIMESTAMP(3),
  ADD COLUMN "expires_at" TIMESTAMP(3),
  ADD COLUMN "approved_by" TEXT,
  ADD COLUMN "approved_at" TIMESTAMP(3),
  ADD COLUMN "revoked_by" TEXT,
  ADD COLUMN "revoked_at" TIMESTAMP(3),
  ADD COLUMN "revoke_kind" TEXT,
  ADD COLUMN "thumbprint" TEXT;

-- The thumbprint (rule 212(a)) was derived from the token hash; renewal now
-- replaces the token, so it is fixed here from today's hash and never changes.
UPDATE "user_devices"
   SET "thumbprint" = lower(substr("token_hash", 1, 4)) || '-' || lower(substr("token_hash", 5, 4)),
       "token_issued_at" = "last_seen_at",
       "current_token_seen_at" = "last_seen_at",
       "expires_at" = "last_seen_at" + INTERVAL '90 days';

ALTER TABLE "user_devices" ALTER COLUMN "expires_at" SET NOT NULL;
ALTER TABLE "user_devices" ALTER COLUMN "thumbprint" SET NOT NULL;

CREATE INDEX "user_devices_status_idx" ON "user_devices"("status");

CREATE TABLE "device_enrollment_codes" (
    "id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "code_hash" TEXT NOT NULL,
    "created_by" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "used_at" TIMESTAMP(3),
    "used_device_id" TEXT,

    CONSTRAINT "device_enrollment_codes_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "device_enrollment_codes_code_hash_key" ON "device_enrollment_codes"("code_hash");
CREATE INDEX "device_enrollment_codes_user_id_idx" ON "device_enrollment_codes"("user_id");

ALTER TABLE "device_enrollment_codes" ADD CONSTRAINT "device_enrollment_codes_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- ─── The `devices` function key ─────────────────────────────────────────────
-- none | read | write. Read sees every account's devices and the pending
-- queue; Read-Write approves, rejects, revokes and issues enrollment codes.
-- Seeded narrowly from `users`, the key that already governed devices (rule
-- 212 gates the per-user device routes on users:read / users:write). Deciding
-- who may use the install from which machine is an administrator's act, so
-- only users=fullwrite (account administration) gets devices=write; a role
-- at users=write or read gets devices=read and must be granted write on
-- purpose; anything else none. requirePermission has no admin bypass, so an
-- unseeded key would read `none` for every existing admin.
--
-- The built-in `restricted` role is skipped (rule 214): its matrix is stored
-- empty and a missing key reads `none`.
--
-- `updatedAt` is bumped so live sessions pick the change up on their next
-- request (the role-version cache) rather than at next login.
UPDATE "roles"
   SET "permissions" = jsonb_set(
         "permissions",
         '{devices}',
         CASE "permissions" ->> 'users'
           WHEN 'fullwrite' THEN '"write"'::jsonb
           WHEN 'write'     THEN '"read"'::jsonb
           WHEN 'read'      THEN '"read"'::jsonb
           ELSE '"none"'::jsonb
         END,
         true),
       "updatedAt" = CURRENT_TIMESTAMP
 WHERE NOT ("permissions" ? 'devices')
   AND NOT ("is_built_in" AND lower("name") = 'restricted');

COMMIT;
