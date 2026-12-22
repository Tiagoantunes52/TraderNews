import { describe, it, expect } from "vitest";
import { parse8KFilings, type EightKFiling } from "@/lib/edgar";
import { detectFilingAlert, FILING_FRESH_DAYS } from "@/lib/filings-detect";
import { EMAIL_ALLOWED_ALERT_TYPES } from "@/lib/alerts";

const NOW = new Date("2026-12-22T22:45:00Z");
const DAY = 86_400_000;

function filing(items: string[], p: Partial<EightKFiling> = {}): EightKFiling {
  return {
    accession: "0001140361-26-015711",
    form: "8-K",
    items,
    acceptedAt: new Date(NOW.getTime() - DAY),
    url: "https://www.sec.gov/Archives/edgar/data/320193/000114036126015711/x.htm",
    ...p,
  };
}

describe("parse8KFilings", () => {
  // Column-oriented, exactly as data.sec.gov/submissions returns it.
  const recent = {
    accessionNumber: ["0001140361-26-042798", "0000320193-26-000099", "0001140361-26-035325", "0000320193-26-000001"],
    form: ["8-K", "4", "8-K/A", "8-K"],
    filingDate: ["2026-11-09", "2026-11-08", "2026-09-01", "2026-01-29"],
    acceptanceDateTime: ["2026-11-09T21:30:40.000Z", "2026-11-08T21:30:40.000Z", "2026-09-01T20:30:35.000Z", "2026-01-29T21:30:33.000Z"],
    items: ["8.01,9.01", "", "5.02", "2.02,9.01"],
    primaryDocument: ["ef_8k.htm", "form4.xml", "ef_8ka.htm", "aapl.htm"],
  };
  const since = new Date("2026-08-01T00:00:00Z");

  it("keeps in-window 8-Ks and amendments, drops other forms and older filings", () => {
    const out = parse8KFilings(recent, "0000320193", since);
    expect(out.map((f) => f.form)).toEqual(["8-K", "8-K/A"]);
    expect(out[0]).toEqual({
      accession: "0001140361-26-042798",
      form: "8-K",
      items: ["8.01", "9.01"],
      acceptedAt: new Date("2026-11-09T21:30:40.000Z"),
      url: "https://www.sec.gov/Archives/edgar/data/320193/000114036126042798/ef_8k.htm",
    });
  });

  it("falls back to the filing date, and to the folder URL without a primary document", () => {
    const [f] = parse8KFilings(
      { form: ["8-K"], accessionNumber: ["1-26-1"], filingDate: ["2026-12-01"], items: ["5.02"] },
      "0000000012",
      since
    );
    expect(f.acceptedAt).toEqual(new Date("2026-12-01"));
    expect(f.url).toBe("https://www.sec.gov/Archives/edgar/data/12/1261/");
  });

  it("returns nothing for a missing block or an unparseable row", () => {
    expect(parse8KFilings(undefined, "1", since)).toEqual([]);
    expect(parse8KFilings({ form: ["8-K"], accessionNumber: ["a"] }, "1", since)).toEqual([]);
  });
});

describe("detectFilingAlert", () => {
  it.each(["1.03", "1.05", "2.04", "3.01", "4.02", "5.01"])("raises a red flag for item %s", (item) => {
    expect(detectFilingAlert("ACME", filing([item, "9.01"]), NOW)?.type).toBe("FILING_RED_FLAG");
  });

  it.each(["2.05", "2.06", "4.01", "5.02"])("raises a notice for item %s", (item) => {
    expect(detectFilingAlert("ACME", filing([item]), NOW)?.type).toBe("FILING_NOTICE");
  });

  it("stays silent on routine items", () => {
    expect(detectFilingAlert("ACME", filing(["2.02", "7.01", "8.01", "1.01", "5.07", "9.01"]), NOW)).toBeNull();
    expect(detectFilingAlert("ACME", filing([]), NOW)).toBeNull();
  });

  it("leads with the red flag but lists every notable item, and links the filing", () => {
    const a = detectFilingAlert("ACME", filing(["5.02", "4.02", "9.01"]), NOW)!;
    expect(a.type).toBe("FILING_RED_FLAG");
    expect(a.title).toBe("ACME 8-K: past financial statements no longer reliable");
    expect(a.message).toContain("item 4.02, past financial");
    expect(a.message).toContain("item 5.02, executive");
    expect(a.message).not.toContain("9.01");
    expect(a.url).toContain("sec.gov");
  });

  it("ignores amendments", () => {
    expect(detectFilingAlert("ACME", filing(["4.02"], { form: "8-K/A" }), NOW)).toBeNull();
  });

  it("alerts up to the freshness limit and not past it", () => {
    const at = (ms: number) => filing(["5.02"], { acceptedAt: new Date(NOW.getTime() - ms) });
    expect(detectFilingAlert("ACME", at(FILING_FRESH_DAYS * DAY), NOW)).not.toBeNull();
    expect(detectFilingAlert("ACME", at(FILING_FRESH_DAYS * DAY + 1), NOW)).toBeNull();
  });

  it("is dashboard-only: neither filing type is emailed", () => {
    expect(EMAIL_ALLOWED_ALERT_TYPES.has("FILING_RED_FLAG")).toBe(false);
    expect(EMAIL_ALLOWED_ALERT_TYPES.has("FILING_NOTICE")).toBe(false);
  });
});
