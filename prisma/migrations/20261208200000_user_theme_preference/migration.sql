BEGIN;

-- Business rule 216: the theme an account chose in the account menu's Themes
-- dialog, stored on the user so the desktop and the phone paint the same one.
-- NULL means "never chosen", which is every existing account: the server
-- default (setting ui.defaultTheme) applies to them, and with no server
-- default each browser keeps the time-of-day theme it had.

ALTER TABLE "users" ADD COLUMN "theme_preference" JSONB;

COMMIT;
