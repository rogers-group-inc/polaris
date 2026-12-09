/**
 * src/jobs/entityRowDnsLookups.ts
 *
 * Two passes over table-with-history rows, every 15 minutes:
 *
 *   1. Business rule 202(a): the DNS name lookup. Look up the reverse (PTR)
 *      name of each row address that has none for its current address (a new
 *      row, a renumbered row) or was last checked over a day ago — only for
 *      widgets that tick the DNS name lookup. Bounded per pass (200
 *      addresses, 8 at a time, 1.5 s each), so a slow name server never
 *      stalls anything else.
 *   2. Business rule 218: reserve the addresses of widgets that tick
 *      `reserveAddresses` as `virtual_server` reservations, raise "address in
 *      use" cards, and release what no row reports any more. Second, so a new
 *      row is named after its DNS name when the server answered.
 *
 * Each pass runs even when the other fails. Scheduler role only: one fleet pass.
 */

import { logger } from "../utils/logger.js";
import { runEntityRowDnsLookups } from "../services/entityRowLookupService.js";
import { runEntityRowReservations } from "../services/entityRowReservationService.js";
import { defineJob } from "./_defineJob.js";

defineJob({
  name: "entityRowDnsLookups",
  intervalMs: 15 * 60 * 1000,
  firstRunDelayMs: 90_000,
  run: async () => {
    try {
      await runEntityRowDnsLookups();
    } catch (err) {
      logger.warn({ err }, "Table-with-history DNS pass failed");
    }
    await runEntityRowReservations();
  },
});
