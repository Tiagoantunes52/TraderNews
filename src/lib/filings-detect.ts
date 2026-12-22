// Which 8-K filings are worth an alert. Pure, so the policy is unit-testable.
//
// Tiers were set from measured frequency (2,317 8-Ks, 103 US names, Dec 2024 – Dec
// 2026): the red-flag items appeared on 3 filings in total, the notice items on about
// 2.4 per stock per year. Earnings (2.02), Reg FD (7.01), "other events" (8.01) and
// material agreements (1.01) are routine — over 80% of filings carry one — so they are
// stored but never alert on their own.

import type { AlertDraft } from "@/lib/alerts";
import type { EightKFiling } from "@/lib/edgar";

export const RED_FLAG_ITEMS: Readonly<Record<string, string>> = {
  "1.03": "bankruptcy or receivership",
  "1.05": "material cybersecurity incident",
  "2.04": "debt repayment accelerated",
  // Also filed for a voluntary move between exchanges, so don't call it a delisting.
  "3.01": "listing notice (delisting warning or exchange move)",
  "4.02": "past financial statements no longer reliable",
  "5.01": "change of control",
};

export const NOTICE_ITEMS: Readonly<Record<string, string>> = {
  "2.05": "restructuring or exit costs",
  "2.06": "material impairment",
  "4.01": "auditor change",
  // One item covers departures, appointments and pay plans; the code can't tell which.
  "5.02": "executive or director change, or executive pay",
};

/**
 * Only filings this recent alert. It bounds the first run (and a newly watched stock)
 * to a few days of real events rather than the whole backfill, while still covering a
 * long weekend or a couple of missed runs.
 */
export const FILING_FRESH_DAYS = 4;

/**
 * Alert for one newly stored filing, or null. The caller guarantees "newly stored";
 * this decides whether it matters. Amendments never alert: an 8-K/A restates or
 * completes an event the original filing already reported.
 */
export function detectFilingAlert(ticker: string, filing: EightKFiling, now: Date): AlertDraft | null {
  if (filing.form !== "8-K") return null;
  if (now.getTime() - filing.acceptedAt.getTime() > FILING_FRESH_DAYS * 86_400_000) return null;

  const redFlags = filing.items.filter((i) => i in RED_FLAG_ITEMS);
  const notices = filing.items.filter((i) => i in NOTICE_ITEMS);
  if (redFlags.length === 0 && notices.length === 0) return null;

  const isRedFlag = redFlags.length > 0;
  const label = (i: string) => RED_FLAG_ITEMS[i] ?? NOTICE_ITEMS[i];
  const lead = isRedFlag ? redFlags[0] : notices[0];
  const all = [...redFlags, ...notices].map((i) => `item ${i}, ${label(i)}`).join("; ");
  return {
    type: isRedFlag ? "FILING_RED_FLAG" : "FILING_NOTICE",
    title: `${ticker} 8-K: ${label(lead)}`,
    message: `${isRedFlag ? "🚩" : "📄"} ${ticker} reported to the SEC: ${all}. Read the filing for what happened.`,
    value: null,
    url: filing.url,
  };
}
