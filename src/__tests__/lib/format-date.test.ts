import { describe, it, expect, vi, afterEach } from "vitest";
import { formatDistanceToNow, formatMarketDay } from "@/lib/format-date";

const NOW = new Date("2026-01-01T12:00:00Z").getTime();

afterEach(() => vi.restoreAllMocks());

function ago(ms: number) {
  return new Date(NOW - ms);
}

describe("formatDistanceToNow()", () => {
  it('returns "just now" for less than 60 seconds ago', () => {
    vi.spyOn(Date, "now").mockReturnValue(NOW);
    expect(formatDistanceToNow(ago(0))).toBe("just now");
    expect(formatDistanceToNow(ago(59_000))).toBe("just now");
  });

  it("returns minutes for 1–59 minutes ago", () => {
    vi.spyOn(Date, "now").mockReturnValue(NOW);
    expect(formatDistanceToNow(ago(60_000))).toBe("1m ago");
    expect(formatDistanceToNow(ago(90_000))).toBe("1m ago");
    expect(formatDistanceToNow(ago(59 * 60_000))).toBe("59m ago");
  });

  it("returns hours for 1–23 hours ago", () => {
    vi.spyOn(Date, "now").mockReturnValue(NOW);
    expect(formatDistanceToNow(ago(60 * 60_000))).toBe("1h ago");
    expect(formatDistanceToNow(ago(23 * 60 * 60_000))).toBe("23h ago");
  });

  it("returns days for 24+ hours ago", () => {
    vi.spyOn(Date, "now").mockReturnValue(NOW);
    expect(formatDistanceToNow(ago(24 * 60 * 60_000))).toBe("1d ago");
    expect(formatDistanceToNow(ago(7 * 24 * 60 * 60_000))).toBe("7d ago");
  });
});

describe("formatMarketDay", () => {
  it("names the New York session, whatever timezone the viewer is in", () => {
    expect(formatMarketDay("2026-12-19T01:00:00.000Z")).toMatch(/18/); // Friday's close, 8pm EST
    expect(formatMarketDay("2026-06-10T00:00:00.000Z")).toMatch(/9/); // 8pm EDT
  });
});
