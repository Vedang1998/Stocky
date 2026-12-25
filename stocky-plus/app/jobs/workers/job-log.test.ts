import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { logFailedJob, logFinishedJob } from "./job-log";

const job = {
  id: "job-1__d2",
  name: "catalog-sync",
  data: { tenant: { shopId: "shop-1" } },
};

describe("the log line of a job", () => {
  const lines: string[] = [];

  beforeEach(() => {
    lines.length = 0;
    vi.spyOn(console, "log").mockImplementation((line) => void lines.push(line));
    vi.spyOn(console, "error").mockImplementation(
      (line) => void lines.push(`E ${line}`),
    );
  });
  afterEach(() => vi.restoreAllMocks());

  it("names the kind of job, the shop and the reason of a failed pass", () => {
    logFinishedJob("Cron", job, { failed: "bulk_not_complete: EXPIRED" });
    expect(lines).toEqual([
      "E Cron job job-1__d2 (catalog-sync) for shop shop-1 failed: bulk_not_complete: EXPIRED",
    ]);
  });

  it("calls only a pass without a failure completed", () => {
    logFinishedJob("Cron", job, null);
    logFinishedJob(
      "Webhook",
      { ...job, name: "webhook", data: { ...job.data, topic: "orders/create" } },
      undefined,
    );
    expect(lines).toEqual([
      "Cron job job-1__d2 (catalog-sync) for shop shop-1 completed",
      "Webhook job job-1__d2 (orders/create) for shop shop-1 completed",
    ]);
  });

  it.each([
    [
      "Received 403\n  from https://files.example/a?Signature=abc&Expires=1",
      "Received 403 from https://files.example/a",
    ],
    ["bad key shpat_0123abc for ann@example.com", "bad key [token] for [email]"],
    [
      '\nInvalid `prisma.x.create()` invocation:\n{ data: { name: "Ann" } }',
      "database error",
    ],
    [
      "Raw query failed. Code: `23505`. Message: `Key (name)=(Ann) already exists`",
      "database error 23505",
    ],
  ])("keeps keys and rows out of the log: %s", (reason, logged) => {
    logFailedJob("Cron", job, reason);
    expect(lines).toEqual([
      `E Cron job job-1__d2 (catalog-sync) for shop shop-1 failed: ${logged}`,
    ]);
  });
});
