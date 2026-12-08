/**
 * src/jobs/entityRowDnsLookups.ts
 *
 * Business rule 202(a): the DNS name lookup on table-with-history rows. Every
 * 15 minutes, look up the reverse (PTR) name of each row address that has
 * none for its current address (a new row, a renumbered row) or was last
 * checked over a day ago — only for widgets that tick the DNS name lookup.
 * Bounded per pass (200 addresses, 8 at a time, 1.5 s each), so a slow name
 * server never stalls anything else. Scheduler role only: one fleet pass.
 */

import { runEntityRowDnsLookups } from "../services/entityRowLookupService.js";
import { defineJob } from "./_defineJob.js";

defineJob({
  name: "entityRowDnsLookups",
  intervalMs: 15 * 60 * 1000,
  firstRunDelayMs: 90_000,
  run: async () => {
    await runEntityRowDnsLookups();
  },
});
