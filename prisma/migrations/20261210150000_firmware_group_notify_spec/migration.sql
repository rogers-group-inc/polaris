-- Group firmware upgrades (business rule 122) take the same recipient picker
-- as a single-device booking (rule 93, 2026-11-09): the booking stores the
-- picker's spec and its email channels beside the resolved To it always had.
--
--   notifyRecipients  the picker's spec (users, addresses, roles, regions,
--                     tags) — resolved afresh against the group's FortiGate
--                     when the summary is sent; NULL = a booking made with
--                     plain addresses (every group booked before this).
--   notifyChannelIds  the email channels the summary goes out on; empty =
--                     the oldest enabled email channel, as before.
BEGIN;

ALTER TABLE "firmware_group_schedules"
    ADD COLUMN "notifyRecipients" JSONB,
    ADD COLUMN "notifyChannelIds" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];

COMMIT;
