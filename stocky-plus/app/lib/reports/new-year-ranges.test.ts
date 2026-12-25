import { describe, expect, it } from "vitest";
import { localDateOf, localRangeToUtc } from "../analytics/shop-calendar";
import { resolveDateRange } from "./params";

/** Orders either side of midnight on 31 December and 1 January, local time. */
const ZONES = [
  "Pacific/Auckland", // UTC+13 in December
  "Australia/Sydney", // UTC+11
  "Europe/London", // UTC+0, summer time later in March
  "America/New_York", // UTC-5
  "America/Los_Angeles", // UTC-8
];

/** The instant a wall-clock time falls in a zone, found by search. */
function instantAt(
  zone: string,
  localDate: string,
  hh: number,
  mm: number,
): Date {
  const target = `${localDate}T${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}`;
  const probe = new Date(`${localDate}T00:00:00Z`).getTime();
  for (let offset = -14 * 60; offset <= 14 * 60; offset += 15) {
    const candidate = new Date(probe + (hh * 60 + mm + offset) * 60_000);
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: zone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    }).formatToParts(candidate);
    const get = (t: string) => parts.find((p) => p.type === t)!.value;
    if (
      `${get("year")}-${get("month")}-${get("day")}T${get("hour")}:${get("minute")}` ===
      target
    ) {
      return candidate;
    }
  }
  throw new Error(`no instant for ${target} in ${zone}`);
}

function inRange(
  order: Date,
  range: { startLocalDate: string; endLocalDate: string },
  zone: string,
) {
  const { startUtc, endUtcExclusive } = localRangeToUtc(
    range.startLocalDate,
    range.endLocalDate,
    zone,
  );
  return order >= startUtc && order < endUtcExclusive;
}

describe.each(ZONES)("reports around New Year in %s", (zone) => {
  const lateDec = (z: string) => instantAt(z, "2026-12-31", 23, 30);
  const earlyJan = (z: string) => instantAt(z, "2027-01-01", 0, 30);

  it("puts 23:30 on 31 December in December and 00:30 on 1 January in January", () => {
    expect(localDateOf(lateDec(zone), zone)).toBe("2026-12-31");
    expect(localDateOf(earlyJan(zone), zone)).toBe("2027-01-01");
  });

  it("Last month, on 5 January, holds the 31 December order and not the 1 January one", () => {
    const { range } = resolveDateRange({
      preset: "last_month",
      start: null,
      end: null,
      today: "2027-01-05",
    });
    expect(range).toMatchObject({
      startLocalDate: "2026-12-01",
      endLocalDate: "2026-12-31",
    });
    expect(inRange(lateDec(zone), range, zone)).toBe(true);
    expect(inRange(earlyJan(zone), range, zone)).toBe(false);
  });

  it("Month to date, on 5 January, holds the 1 January order and not the 31 December one", () => {
    const { range } = resolveDateRange({
      preset: "month_to_date",
      start: null,
      end: null,
      today: "2027-01-05",
    });
    expect(inRange(earlyJan(zone), range, zone)).toBe(true);
    expect(inRange(lateDec(zone), range, zone)).toBe(false);
  });

  it("Last 30 days, on 1 January, ends on 31 December and holds that day's late order", () => {
    const { range } = resolveDateRange({
      preset: "last_30_days",
      start: null,
      end: null,
      today: "2027-01-01",
    });
    expect(range).toMatchObject({
      startLocalDate: "2026-12-02",
      endLocalDate: "2026-12-31",
    });
    expect(inRange(lateDec(zone), range, zone)).toBe(true);
    expect(inRange(earlyJan(zone), range, zone)).toBe(false);
  });

  it("a custom range over the New Year holds both orders, and one day holds one each", () => {
    const both = { startLocalDate: "2026-12-31", endLocalDate: "2027-01-01" };
    expect(inRange(lateDec(zone), both, zone)).toBe(true);
    expect(inRange(earlyJan(zone), both, zone)).toBe(true);
    const day = { startLocalDate: "2026-12-31", endLocalDate: "2026-12-31" };
    expect(inRange(lateDec(zone), day, zone)).toBe(true);
    expect(inRange(earlyJan(zone), day, zone)).toBe(false);
  });
});

describe("a daylight saving change inside a range", () => {
  it("keeps an order made after the clocks go back on its own day", () => {
    const zone = "America/New_York";
    const day = { startLocalDate: "2026-11-01", endLocalDate: "2026-11-01" };
    const lateNight = instantAt(zone, "2026-11-01", 23, 30);
    const nextMorning = instantAt(zone, "2026-11-02", 0, 30);
    expect(inRange(lateNight, day, zone)).toBe(true);
    expect(inRange(nextMorning, day, zone)).toBe(false);
  });

  it("keeps an order made after the clocks go forward on its own day", () => {
    const zone = "Europe/London";
    const day = { startLocalDate: "2027-03-28", endLocalDate: "2027-03-28" };
    const lateNight = instantAt(zone, "2027-03-28", 23, 30);
    const nextMorning = instantAt(zone, "2027-03-29", 0, 30);
    expect(inRange(lateNight, day, zone)).toBe(true);
    expect(inRange(nextMorning, day, zone)).toBe(false);
  });
});
