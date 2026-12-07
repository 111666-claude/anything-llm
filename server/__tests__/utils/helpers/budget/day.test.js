const {
  utcDayKey,
  utcDayKeyFrom,
} = require("../../../../utils/helpers/budget/day");

describe("budget/day UTC day keys", () => {
  it("formats a fixed date as a UTC YYYY-MM-DD key", () => {
    // 2026-06-10T23:30:00Z is unambiguously the 10th in UTC.
    expect(utcDayKey(new Date("2026-06-10T23:30:00Z"))).toBe("2026-06-10");
  });

  it("rolls to the next UTC day at the UTC midnight boundary, not local time", () => {
    expect(utcDayKey(new Date("2026-06-10T23:59:59Z"))).toBe("2026-06-10");
    expect(utcDayKey(new Date("2026-06-11T00:00:00Z"))).toBe("2026-06-11");
  });

  it("parses an ISO string into its UTC day", () => {
    expect(utcDayKeyFrom("2026-06-10T01:02:03.000Z")).toBe("2026-06-10");
  });

  it("falls back to today for missing or unparsable input instead of throwing", () => {
    expect(utcDayKeyFrom(null)).toBe(utcDayKey());
    expect(utcDayKeyFrom(undefined)).toBe(utcDayKey());
    expect(utcDayKeyFrom("not-a-date")).toBe(utcDayKey());
  });
});
