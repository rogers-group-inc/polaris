-- Business rule 141 (g): the Conflicts view's My conflicts / All conflicts
-- choice is kept per account, and the pending-conflict count (Alerts badge,
-- sidebar Events dot) follows it. Wrapped per rule 197.
BEGIN;
ALTER TABLE "users" ADD COLUMN "conflict_scope" TEXT NOT NULL DEFAULT 'all';
COMMIT;
