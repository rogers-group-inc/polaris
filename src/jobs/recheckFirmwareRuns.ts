/**
 * src/jobs/recheckFirmwareRuns.ts
 *
 * Business rule 221: a firmware run that ended failed or unverified is
 * re-checked once a day against the version its device now reports, until it
 * reaches the run's target or the target stops being the device's primary
 * image. The decision and the writes are
 * services/firmwareRunFollowUpService.ts → recheckFirmwareRuns.
 *
 * Cadence: hourly, so each run is re-checked within an hour of its 24 h mark.
 * A tick with nothing due is one indexed query (status); failed / unverified
 * runs are few, and a tick takes at most 500 of them.
 */

import { logger } from "../utils/logger.js";
import { defineJob } from "./_defineJob.js";
import { recheckFirmwareRuns } from "../services/firmwareRunFollowUpService.js";

defineJob({
  name: "recheckFirmwareRuns",
  intervalMs: 60 * 60 * 1000,
  firstRunDelayMs: 5 * 60 * 1000,
  run: async () => {
    const result = await recheckFirmwareRuns();
    if (result.checked) logger.info(result, "re-checked failed / unverified firmware runs");
  },
});
