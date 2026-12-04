/**
 * src/jobs/ensureFirstAdmin.ts
 *
 * One-shot startup job (business rule 207): an install with no accounts gets
 * one administrator, its password in `<state dir>/initial-admin-password`; and
 * that file is deleted once its password no longer signs the account in. Runs
 * on the migrations role (web / all) only. Not marker-guarded: an empty users
 * table is the condition, and a non-empty one makes it a no-op.
 *
 * Import this module from src/app.ts to activate it:
 *   import "./jobs/ensureFirstAdmin.js";
 */

import { logger } from "../utils/logger.js";
import { runInstrumentedJob } from "./_metrics.js";
import { ensureFirstAdmin, retireInitialAdminPasswordFile } from "../services/firstAdminService.js";

async function run(): Promise<void> {
  try {
    await runInstrumentedJob("ensureFirstAdmin", async () => {
      const result = await ensureFirstAdmin();
      if (result.created && result.passwordFile) {
        logger.warn(
          { username: result.username, passwordFile: result.passwordFile },
          "No accounts existed: created the first administrator — its password is in the file named here (readable only on this host); change it after signing in",
        );
      } else if (result.created) {
        // The state dir is read-only, so the console is the only place left to
        // hand the password over — the same fallback the setup token uses.
        console.log(
          `\n  Polaris created the first administrator.\n    Username: ${result.username}\n    Password: ${result.password}\n  The state directory is not writable, so this is the only copy. Change it after signing in.\n`,
        );
      } else if (result.reason === "no-admin-role") {
        logger.error("No accounts exist and the built-in admin role is missing, so no first administrator was created");
      }
      if (!result.created) await retireInitialAdminPasswordFile();
    });
  } catch (err) {
    logger.error(err, "Failed to check for or create the first administrator");
  }
}

run();
