/**
 * src/utils/logger.ts
 */

import pino from "pino";

export const logger = pino({
  level: process.env.LOG_LEVEL ?? "info",
  // Cookies carry the session id and the device token (rule 212(b)); neither
  // is ever written to a log, even if a future line logs a request's headers.
  redact: {
    paths: [
      "req.headers.cookie",
      "headers.cookie",
      'res.headers["set-cookie"]',
      'headers["set-cookie"]',
      "deviceToken",
      "*.deviceToken",
      "enrollmentCode",
      "*.enrollmentCode",
    ],
    censor: "[redacted]",
  },
  transport:
    process.env.NODE_ENV !== "production"
      ? { target: "pino-pretty" }
      : undefined,
});
