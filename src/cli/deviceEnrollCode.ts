/**
 * src/cli/deviceEnrollCode.ts — the registered-device gate's break-glass
 * (business rule 212(b)).
 *
 *   npm run device:enroll-code -- <username>
 *
 * Issues a one-time enrollment code for one account from the HOST, with no web
 * sign-in: how the first administrator gets in once POLARIS_DEVICE_GATE=on, and
 * how anyone locked out gets back. Needs shell access to the install and its
 * .env — the same access that can switch the gate off — so it grants nothing a
 * stolen web login could reach. The code is printed once; only its hash is
 * stored, and the issue is recorded as an Event with actor "cli".
 *
 * Compiled with the app (dist/cli/deviceEnrollCode.js), so it runs on every
 * install shape: RHEL (`cd /opt/polaris && sudo -u polaris npm run
 * device:enroll-code -- alice`), and the container (`podman exec -it <c> npm
 * run device:enroll-code -- alice`).
 */

import { prisma } from "../db.js";
import { issueEnrollmentCode } from "../services/deviceGateService.js";
import { deviceGateConfig } from "../services/deviceGateSettingsService.js";

async function main(): Promise<number> {
  const username = (process.argv[2] ?? "").trim();
  if (!username) {
    process.stderr.write("Usage: npm run device:enroll-code -- <username>\n");
    return 2;
  }
  const user = await prisma.user.findUnique({ where: { username }, select: { id: true, disabledAt: true } });
  if (!user) {
    process.stderr.write(`No account named "${username}".\n`);
    return 1;
  }
  if (user.disabledAt) {
    process.stderr.write(`The account "${username}" is disabled.\n`);
    return 1;
  }
  const cfg = await deviceGateConfig();
  const issued = await issueEnrollmentCode(user.id, "cli", cfg);
  const minutes = Math.round(cfg.enrollCodeMs / 60_000);
  process.stdout.write(
    [
      `Enrollment code for ${issued.username}: ${issued.code}`,
      `It works once, only for ${issued.username}, and expires in ${minutes} minutes (${issued.expiresAt.toISOString()}).`,
      `Give it to ${issued.username} over a channel you trust. It does not sign anyone in: ${issued.username} signs in with their own credentials as usual, then enters it under "I have an enrollment code" on the registration screen to register the browser they are on.`,
      cfg.enabled ? "" : "Note: Require Browser Registration is off on this server, so no registered browser is needed to sign in right now.",
    ]
      .filter(Boolean)
      .join("\n") + "\n",
  );
  return 0;
}

main()
  .then(async (code) => {
    // Let the fire-and-forget audit Event land before the pool closes.
    await new Promise((r) => setTimeout(r, 500));
    await prisma.$disconnect();
    process.exit(code);
  })
  .catch(async (err) => {
    process.stderr.write(`Could not issue a code: ${(err as Error)?.message ?? err}\n`);
    await prisma.$disconnect().catch(() => {});
    process.exit(1);
  });
