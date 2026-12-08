BEGIN;

-- Business rule 212: the browsers and apps a user has signed in from.
-- A new, empty table: no backfill, so every account's next sign-in registers
-- its first device (flagged firstDeviceForAccount on the auth.device.new Event).

CREATE TABLE "user_devices" (
    "id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "token_hash" TEXT NOT NULL,
    "label" TEXT NOT NULL,
    "name" TEXT,
    "user_agent" TEXT,
    "status" TEXT NOT NULL DEFAULT 'active',
    "auth_provider" TEXT,
    "first_seen_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "last_seen_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "last_ip" TEXT,
    "last_session_id" TEXT,

    CONSTRAINT "user_devices_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "user_devices_user_id_token_hash_key" ON "user_devices"("user_id", "token_hash");
CREATE INDEX "user_devices_last_session_id_idx" ON "user_devices"("last_session_id");

ALTER TABLE "user_devices" ADD CONSTRAINT "user_devices_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

COMMIT;
