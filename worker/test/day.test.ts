import { describe, expect, it } from "vitest";
import { kstDay, kstMonth, monthDays, previousMonth, secondsUntilKstMidnight, secondsUntilUtcMidnight, utcDay } from "../day";

describe("kstDay", () => {
  it("rolls over at Korean midnight (15:00 UTC)", () => {
    expect(kstDay(new Date("2026-10-18T14:59:59Z"))).toBe("2026-10-18");
    expect(kstDay(new Date("2026-10-18T15:00:00Z"))).toBe("2026-10-19");
    expect(kstDay(new Date("2026-10-18T15:30:00Z"))).toBe("2026-10-19");
    expect(utcDay(new Date("2026-10-18T15:30:00Z"))).toBe("2026-10-18");
  });

  it("crosses month and year ends", () => {
    expect(kstDay(new Date("2026-10-31T16:00:00Z"))).toBe("2026-11-01");
    expect(kstDay(new Date("2026-12-31T15:00:00Z"))).toBe("2027-01-01");
  });
});

describe("months", () => {
  it("uses the Korean month", () => {
    expect(kstMonth(new Date("2026-10-31T14:59:59Z"))).toBe("2026-10");
    expect(kstMonth(new Date("2026-10-31T15:00:00Z"))).toBe("2026-11");
    expect(kstMonth(new Date("2026-12-31T15:00:00Z"))).toBe("2027-01");
  });

  it("steps back a month and gives day bounds", () => {
    expect(previousMonth("2026-10")).toBe("2026-09");
    expect(previousMonth("2027-01")).toBe("2026-12");
    expect(monthDays("2026-10")).toEqual({ first: "2026-10-01", next: "2026-11-01" });
    expect(monthDays("2026-12")).toEqual({ first: "2026-12-01", next: "2027-01-01" });
  });
});

describe("seconds until midnight", () => {
  it("counts to the next KST midnight", () => {
    expect(secondsUntilKstMidnight(new Date("2026-10-18T03:00:00Z"))).toBe(12 * 3600); // KST 12:00
    expect(secondsUntilKstMidnight(new Date("2026-10-18T14:59:00Z"))).toBe(60); // KST 23:59
    expect(secondsUntilKstMidnight(new Date("2026-10-18T15:00:00Z"))).toBe(24 * 3600); // KST 00:00
  });

  it("counts to the next UTC midnight", () => {
    expect(secondsUntilUtcMidnight(new Date("2026-10-18T03:00:00Z"))).toBe(21 * 3600);
    expect(secondsUntilUtcMidnight(new Date("2026-10-18T23:59:59.500Z"))).toBe(1);
  });
});
