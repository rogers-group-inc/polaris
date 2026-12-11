/**
 * src/jobs/certRenewal.ts — automatic HTTPS certificate rotation (rule 222).
 *
 * Every web node, every 5 minutes. The state transitions (take a dropped
 * certificate, roll over, retire the old pin) run under an install-wide
 * advisory lock inside the service, so an HA pair advances the schedule once;
 * the local install and status.json run on each node, because each node has
 * its own certificate file. A no-op while the source is "off".
 */

import { runCertRenewalTick } from "../services/certRotationService.js";
import { defineJob } from "./_defineJob.js";

defineJob({
  name: "certRenewal",
  intervalMs: 5 * 60 * 1000,
  firstRunDelayMs: 90_000,
  run: () => runCertRenewalTick(),
});
