/**
 * src/jobs/expireIdleBrowsers.ts — business rule 212(d) idle expiry.
 *
 * Hourly: a registered browser not seen for the Browser Registration tab's
 * "Expire a browser not seen for (days)" is marked expired (status revoked,
 * revokeKind "expired") and stays listed. Its cookie already stopped working
 * the moment it went past the limit (deviceGateService.resolveDevice); this
 * makes the lists say so and ends any session still bound to it.
 *
 * Scale: one indexed select (bounded at 5000) and one UPDATE per tick, plus
 * one batched session DELETE; nothing per row.
 */

import { expireIdleDevices } from "../services/deviceGateService.js";
import { logger } from "../utils/logger.js";
import { defineJob } from "./_defineJob.js";

defineJob({
  name: "expireIdleBrowsers",
  intervalMs: 60 * 60 * 1000,
  firstRunDelayMs: 5 * 60 * 1000,
  run: async () => {
    const count = await expireIdleDevices();
    if (count > 0) logger.info({ count }, "Expired registered browsers not seen within the idle limit");
  },
});
