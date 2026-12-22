import { db } from "@/lib/db";
import { processWithBudget } from "@/lib/concurrency";
import { get8KFilings, resolveCik } from "@/lib/edgar";
import { detectFilingAlert } from "@/lib/filings-detect";
import { isInsiderEligible } from "@/lib/insider-sources";
import { reportError } from "@/lib/observability";
import { STAGE_BUDGET_MS, processAlerts, watchedStocksWhere, type PendingAlert, type StageOptions } from "./shared";

// One SEC request per stock, so two lanes stay far below the 10 req/s limit.
const FILINGS_CONCURRENCY = Number(process.env.PIPELINE_FILINGS_CONCURRENCY) || 2;
const FILINGS_BACKFILL_DAYS = Number(process.env.FILINGS_BACKFILL_DAYS) || 90;

export type FilingsStageResult = {
  stage: "filings";
  attempted: number;
  created: number; // filings stored for the first time
  alerts: number;
  errors: string[];
  done: true;
};

// ── 8-K filings ──────────────────────────────────────────────────────────────
//
// SEC 8-Ks (material events) for each watched US company. Alerts only: nothing here
// feeds a score, an estimate or the paper book.
//
// Single-shot (`done: true`) like congress, and safe to run any number of times a day:
// the unique key decides what is new, so a filing can alert once and only once. ETFs,
// crypto and non-US listings are filtered out; foreign issuers listed in the US (ARM,
// SPOT) file 6-Ks, which have no item codes, so they simply yield nothing.
export async function runFilingsStage(opts: StageOptions = {}): Promise<FilingsStageResult> {
  const errors: string[] = [];
  const pendingAlerts: PendingAlert[] = [];
  let created = 0;

  const now = new Date();
  const since = new Date(now.getTime() - FILINGS_BACKFILL_DAYS * 24 * 60 * 60 * 1000);

  const candidates = await db.stock.findMany({ where: watchedStocksWhere(), select: { id: true, ticker: true } });
  const worklist = candidates.filter((s) => isInsiderEligible(s.ticker));

  const outcome = await processWithBudget(
    worklist,
    async (stock) => {
      try {
        const cik = await resolveCik(stock.ticker);
        if (!cik) return;
        const filings = await get8KFilings(cik, since);
        if (filings.length === 0) return;

        // Returns only the rows actually inserted, so "new" is decided by the database
        // in one statement rather than by a read that another run could race.
        const inserted = await db.filing.createManyAndReturn({
          data: filings.map((f) => ({ stockId: stock.id, ...f })),
          skipDuplicates: true,
          select: { accession: true },
        });
        created += inserted.length;

        const isNew = new Set(inserted.map((r) => r.accession));
        for (const f of filings) {
          if (!isNew.has(f.accession)) continue;
          const draft = detectFilingAlert(stock.ticker, f, now);
          if (draft) pendingAlerts.push({ stockId: stock.id, ticker: stock.ticker, draft });
        }
      } catch (e) {
        errors.push(`Filings failed for ${stock.ticker}: ${String(e)}`);
      }
    },
    { concurrency: opts.concurrency ?? FILINGS_CONCURRENCY, deadline: Date.now() + (opts.budgetMs ?? STAGE_BUDGET_MS) }
  );
  if (!outcome.done) errors.push(`Filings ran out of time with ${outcome.remaining} stock(s) unchecked`);

  let alerts = 0;
  try {
    const res = await processAlerts(pendingAlerts);
    alerts = res.count;
    errors.push(...res.errors);
  } catch (e) {
    errors.push(`Alert processing failed: ${String(e)}`);
    reportError("alert_processing_failed", e, { stage: "filings" });
  }

  return { stage: "filings", attempted: outcome.processed, created, alerts, errors, done: true };
}
