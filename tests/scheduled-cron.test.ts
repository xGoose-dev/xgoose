import assert from "node:assert/strict";
import { test } from "node:test";
import { nextScheduledRun } from "../apps/chrome/src/background/scheduledCron";

const next = (cron: string, date: string, zone = "America/Chicago") =>
  new Date(nextScheduledRun(cron, zone, Date.parse(date))).toISOString();

test("computes the next cron occurrence in the saved time zone across daylight saving", () => {
  assert.equal(next("0 9 * * MON-FRI", "2026-03-06T15:00:00Z"), "2026-03-09T14:00:00.000Z");
  assert.equal(next("*/15 * * * *", "2026-12-07T16:15:20Z"), "2026-12-07T16:30:00.000Z");
  assert.equal(next("0 9 13 * FRI", "2026-12-10T15:00:00Z"), "2026-12-11T15:00:00.000Z");
});

test("rejects invalid cron fields, impossible occurrences and invalid time zones", () => {
  for (const cron of ["@daily", "* * * * * *", "61 * * * *", "0 0 31 FEB *", "H 9 * * *"]) {
    assert.throws(() => next(cron, "2026-12-07T16:00:00Z"), /cron expression/);
  }
  assert.throws(() => next("0 9 * * *", "2026-12-07T16:00:00Z", "Invalid/Zone"), /valid time zone/);
});
