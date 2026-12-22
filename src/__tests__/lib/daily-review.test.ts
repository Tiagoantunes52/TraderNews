import { describe, it, expect } from "vitest";
import {
  replayDecisions,
  auditBarFreshness,
  auditClosedPositions,
  auditCorporateActions,
  closedPositionAuditConfig,
  auditOpenPositions,
  auditEntries,
  auditRiskBlocks,
  auditRunProvenance,
  auditTrackingError,
  reconcileBroker,
  auditHealth,
  auditStageErrors,
  classifyStageError,
  summarizeStrategies,
  tuningSignals,
  overallStatus,
  rankFindings,
  type AuditPosition,
  type ClosedTradeStat,
  type DecisionRecord,
  type Finding,
  type HealthInput,
  type PaperRunLog,
} from "@/lib/daily-review";
import { DEFAULT_RISK_CONFIG, type RiskConfig, type Strategy } from "@/lib/paper-trading";
import { DEFAULT_RISK_LIMITS, type RiskBlockReason } from "@/lib/portfolio-risk";
import { SENTIMENT_CARRIED_FORWARD_WARNING } from "@/lib/sentiment-blend";
import { NON_CODE_CODES } from "@/lib/pick-finding";

const cfg: RiskConfig = { ...DEFAULT_RISK_CONFIG };
const day = (n: number) => new Date(Date.UTC(2026, 6, n));

const codes = (findings: Finding[]) => findings.map((f) => f.code);

function decision(over: Partial<DecisionRecord> = {}): DecisionRecord {
  return {
    stockId: "s1",
    ticker: "AAPL",
    strategy: "COMBINED_RM",
    inputs: {
      score: 0.6,
      signal: "BUY",
      price: 100,
      confidence: 0.8,
      atrPct: 2,
      runsSinceEntry: 0,
      isNewRun: true,
      open: null,
    },
    action: { type: "NONE" },
    ...over,
  };
}

function runLog(decisions: DecisionRecord[]): PaperRunLog {
  return {
    version: 1,
    ranAt: day(20).toISOString(),
    flags: { riskBooks: true, riskLimits: true, brokerStops: true, insiderBook: false, nearClose: true },
    cfg,
    decisions,
    errors: [],
    counts: { simOpened: 0, simClosed: 0, ordersSubmitted: 0 },
  };
}

function position(over: Partial<AuditPosition> = {}): AuditPosition {
  return {
    id: "p1",
    ticker: "AAPL",
    strategy: "COMBINED_RM" as Strategy,
    status: "CLOSED",
    qty: 10,
    entryDate: day(1),
    entryPrice: 100,
    confidence: 0.8,
    entryScore: 0.6,
    entrySignal: "BUY",
    entryAtrPct: 2,
    peakPrice: 100,
    bearishStreak: 0,
    staleStreak: 0,
    lastMarkDate: day(20),
    lastMarkPrice: 100,
    exitDate: day(20),
    exitPrice: 100,
    exitReason: null,
    realizedPnl: 0,
    ...over,
  };
}

describe("replayDecisions", () => {
  it("passes when the logged action matches what the rules produce", () => {
    // Flat, score above the deadband and confidence above the floor → OPEN.
    const log = runLog([
      decision({
        action: { type: "OPEN", qty: (cfg.riskPerTrade * 0.8) / 0.06 / 100, price: 100 },
      }),
    ]);
    expect(replayDecisions(log)).toEqual([]);
  });

  it("flags an action type the rules disagree with", () => {
    // Same inputs as above, but the run claims it did nothing.
    const log = runLog([decision({ action: { type: "NONE" } })]);
    const found = replayDecisions(log);
    expect(codes(found)).toEqual(["REPLAY_TYPE_MISMATCH"]);
    expect(found[0].severity).toBe("fail");
    expect(found[0].detail).toContain("OPEN");
  });

  it("flags a mislabelled exit rung", () => {
    // Deep underwater → the hard stop is the first rung that matches.
    const log = runLog([
      decision({
        inputs: {
          score: 0.6,
          signal: "BUY",
          price: 50,
          confidence: 0.8,
          atrPct: 2,
          runsSinceEntry: 10,
          isNewRun: true,
          open: { qty: 10, entryPrice: 100, peakPrice: 100, bearishStreak: 0, staleStreak: 0, entryAtrPct: 2 },
        },
        action: { type: "CLOSE", price: 50, reason: "TRAIL" },
      }),
    ]);
    const found = replayDecisions(log);
    expect(codes(found)).toEqual(["REPLAY_REASON_MISMATCH"]);
    expect(found[0].detail).toContain("first-match-wins");
  });

  it("flags a position sized differently from the rules", () => {
    const log = runLog([decision({ action: { type: "OPEN", qty: 999, price: 100 } })]);
    expect(codes(replayDecisions(log))).toEqual(["REPLAY_SIZE_MISMATCH"]);
  });

  it("gates COMBINED_RM entry on the logged entryScore, not the combined score", () => {
    // combinedEntryUsesQuant=0 books enter on sentiment alone (entryScoreFor), so the
    // combined `score` can sit below the deadband while the entry is still correct.
    // Without the logged entryScore the replay has no way to know that and manufactures
    // a mismatch — this is the CART/COMBINED_RM bug (REPLAY_TYPE_MISMATCH false positive).
    const log = runLog([
      decision({
        inputs: {
          score: 0.122, // combined score: below entryScoreMin (0.25) on its own
          entryScore: 0.6, // sentiment score that actually gated the entry
          signal: "NEUTRAL",
          price: 44.62,
          confidence: 0.8,
          atrPct: 2,
          runsSinceEntry: 0,
          isNewRun: true,
          open: null,
        },
        action: { type: "OPEN", qty: (cfg.riskPerTrade * 0.8) / 0.06 / 44.62, price: 44.62 },
      }),
    ]);
    expect(replayDecisions(log)).toEqual([]);
  });

  it("falls back to score when entryScore is absent (pre-existing logs)", () => {
    const log = runLog([
      decision({
        inputs: {
          score: 0.122,
          signal: "NEUTRAL",
          price: 44.62,
          confidence: 0.8,
          atrPct: 2,
          runsSinceEntry: 0,
          isNewRun: true,
          open: null,
        },
        action: { type: "NONE" },
      }),
    ]);
    expect(replayDecisions(log)).toEqual([]);
  });

  it("replays the pure books through the signal-only reconciler", () => {
    const log = runLog([
      decision({
        strategy: "COMBINED",
        inputs: {
          score: -0.5,
          signal: "SELL",
          price: 90,
          confidence: 0.8,
          atrPct: null,
          runsSinceEntry: 3,
          isNewRun: true,
          open: { qty: 10, entryPrice: 100, peakPrice: 100, bearishStreak: 0, staleStreak: 0, entryAtrPct: null },
        },
        // Pure books close on any non-buy and carry no rung.
        action: { type: "CLOSE", price: 90, reason: null },
      }),
    ]);
    expect(replayDecisions(log)).toEqual([]);
  });

  it("uses the config captured in the log, not today's", () => {
    // entryScoreMin raised above the score: with the logged (default) config the
    // OPEN is correct, and a stricter config today must not manufacture a finding.
    const log = runLog([decision({ action: { type: "OPEN", qty: (cfg.riskPerTrade * 0.8) / 0.06 / 100, price: 100 } })]);
    log.cfg = { ...cfg };
    expect(replayDecisions(log)).toEqual([]);
  });
});

describe("auditClosedPositions", () => {
  it("accepts a stop-out at or below the stop level", () => {
    // entryAtrPct 2% × atrStopMult 2.5 = 5%, floored to atrStopFloorPct 6%.
    const p = position({ exitReason: "STOP", exitPrice: 94, realizedPnl: 10 * (94 - 100) });
    expect(auditClosedPositions([p], cfg, null)).toEqual([]);
  });

  it("flags a stop-out above the stop level", () => {
    const p = position({ exitReason: "STOP", exitPrice: 99, realizedPnl: 10 * (99 - 100) });
    const found = auditClosedPositions([p], cfg, null);
    expect(codes(found)).toContain("EXIT_STOP_ABOVE_TRIGGER");
    expect(found[0].severity).toBe("warn");
  });

  it("softens findings to info when the config changed mid-position", () => {
    const p = position({ exitReason: "STOP", exitPrice: 99, realizedPnl: 10 * (99 - 100) });
    const found = auditClosedPositions([p], cfg, day(10));
    expect(found[0].severity).toBe("info");
    expect(found[0].detail).toContain("trading config changed");
  });

  it("flags a trailing exit that was never armed", () => {
    const p = position({
      exitReason: "TRAIL",
      exitPrice: 102,
      peakPrice: 103, // below entry × (1 + 8%) = 108
      realizedPnl: 10 * (102 - 100),
    });
    expect(codes(auditClosedPositions([p], cfg, null))).toContain("EXIT_TRAIL_NOT_ARMED");
  });

  it("flags an exit inside the min-hold window", () => {
    const p = position({
      exitReason: "SIGNAL",
      entryDate: day(19), // 1 run held, min-hold is 3
      exitDate: day(20),
      exitPrice: 95,
      bearishStreak: 2,
      realizedPnl: 10 * (95 - 100),
    });
    expect(codes(auditClosedPositions([p], cfg, null))).toContain("EXIT_DURING_MIN_HOLD");
  });

  it("flags a signal exit without a confirmed streak", () => {
    const p = position({ exitReason: "SIGNAL", exitPrice: 95, bearishStreak: 1, realizedPnl: 10 * (95 - 100) });
    expect(codes(auditClosedPositions([p], cfg, null))).toContain("EXIT_SIGNAL_UNCONFIRMED");
  });

  it("flags a decay exit taken at a loss", () => {
    const p = position({ exitReason: "DECAY", exitPrice: 95, staleStreak: 6, realizedPnl: 10 * (95 - 100) });
    expect(codes(auditClosedPositions([p], cfg, null))).toContain("EXIT_DECAY_AT_LOSS");
  });

  it("flags a time stop on a position that wasn't flat", () => {
    const p = position({
      exitReason: "TIME",
      entryDate: day(1),
      exitDate: day(30),
      exitPrice: 112, // +12%, outside the ±3% dead-money band
      realizedPnl: 10 * (112 - 100),
    });
    expect(codes(auditClosedPositions([p], cfg, null))).toContain("EXIT_TIME_OUT_OF_BAND");
  });

  it("flags realized P&L that doesn't match the fill, as a failure", () => {
    const p = position({ exitReason: "STOP", exitPrice: 90, realizedPnl: -50 }); // should be -100
    const found = auditClosedPositions([p], cfg, null);
    const mismatch = found.find((f) => f.code === "REALIZED_PNL_MISMATCH");
    expect(mismatch?.severity).toBe("fail");
  });

  it("ignores pure books and pre-instrumentation rows", () => {
    const pure = position({ strategy: "COMBINED" as Strategy, exitReason: "SIGNAL", exitPrice: 50 });
    const legacy = position({ exitReason: null, exitPrice: 50 });
    expect(auditClosedPositions([pure, legacy], cfg, null)).toEqual([]);
  });
});

describe("closedPositionAuditConfig", () => {
  it("prefers the run log's config over a freshly reloaded one", () => {
    const log = runLog([]);
    log.cfg = { ...cfg, signalConfirmRuns: 1 };
    expect(closedPositionAuditConfig(log, cfg).signalConfirmRuns).toBe(1);
  });

  it("falls back to the fresh config when there's no run log for today", () => {
    expect(closedPositionAuditConfig(null, cfg)).toBe(cfg);
  });

  it("stops a signal-confirm knob change from manufacturing EXIT_SIGNAL_UNCONFIRMED", () => {
    // The position closed under a run log where signalConfirmRuns was 1 (so a
    // single-run bearish streak was a legitimate confirmed exit); today's freshly
    // reloaded config has since moved to 2 — e.g. an env-pinned override changed
    // between the paper stage and the review stage, which leaves no DB edit trace
    // for cfgChangedAt to catch.
    const log = runLog([]);
    log.cfg = { ...cfg, signalConfirmRuns: 1 };
    const freshCfg = { ...cfg, signalConfirmRuns: 2 };
    const p = position({ exitReason: "SIGNAL", exitPrice: 95, bearishStreak: 1, realizedPnl: 10 * (95 - 100) });

    expect(codes(auditClosedPositions([p], closedPositionAuditConfig(log, freshCfg), null))).not.toContain(
      "EXIT_SIGNAL_UNCONFIRMED"
    );
    // Sanity check: without the fix (auditing against the fresh config directly),
    // this same position would have been flagged.
    expect(codes(auditClosedPositions([p], freshCfg, null))).toContain("EXIT_SIGNAL_UNCONFIRMED");
  });
});

describe("auditOpenPositions", () => {
  it("says nothing about a healthy open position", () => {
    const p = position({ status: "OPEN", exitDate: null, exitPrice: null, lastMarkPrice: 105, peakPrice: 105 });
    expect(auditOpenPositions([p], cfg, day(20))).toEqual([]);
  });

  it("flags a position still open that meets the stop", () => {
    const p = position({
      status: "OPEN",
      exitDate: null,
      exitPrice: null,
      lastMarkPrice: 80, // well through the 6% stop
      lastMarkDate: day(20),
    });
    const found = auditOpenPositions([p], cfg, day(20));
    expect(codes(found)).toContain("MISSED_EXIT");
    expect(found[0].severity).toBe("fail");
    expect(found[0].detail).toContain("STOP");
  });

  it("flags an insider position held past its hold period", () => {
    const p = position({
      strategy: "INSIDER" as Strategy,
      status: "OPEN",
      entryDate: day(1),
      exitDate: null,
      exitPrice: null,
      lastMarkPrice: 105,
      lastMarkDate: new Date(Date.UTC(2026, 10, 1)),
    });
    const found = auditOpenPositions([p], cfg, new Date(Date.UTC(2026, 10, 1)));
    expect(codes(found)).toContain("MISSED_EXIT");
  });

  it("does not blame the exit ladder for a position the stage never marked", () => {
    // Deep through the stop, but stale — the stage never got to evaluate it, so the
    // honest finding is the missing mark, not a missed exit.
    const p = position({
      status: "OPEN",
      exitDate: null,
      exitPrice: null,
      lastMarkPrice: 60,
      lastMarkDate: day(17),
    });
    const found = auditOpenPositions([p], cfg, day(20));
    expect(codes(found)).toEqual(["POSITIONS_NOT_MARKED"]);
  });

  it("collapses unmarked positions into a single finding", () => {
    const stale = ["AAPL", "MSFT", "NVDA"].map((ticker, i) =>
      position({
        id: `p${i}`,
        ticker,
        status: "OPEN",
        exitDate: null,
        exitPrice: null,
        lastMarkPrice: 101,
        lastMarkDate: day(19),
      })
    );
    const found = auditOpenPositions(stale, cfg, day(20));
    expect(found).toHaveLength(1);
    expect(found[0].code).toBe("POSITIONS_NOT_MARKED");
    expect(found[0].severity).toBe("warn");
    expect(found[0].refs?.positions).toBe(3);
    expect(found[0].detail).toContain("AAPL");
  });

  it("escalates to a failure once marks go badly stale", () => {
    const p = position({
      status: "OPEN",
      exitDate: null,
      exitPrice: null,
      lastMarkPrice: 101,
      lastMarkDate: day(10),
    });
    expect(auditOpenPositions([p], cfg, day(20))[0].severity).toBe("fail");
  });

  it("skips positions with no mark price", () => {
    const p = position({ status: "OPEN", exitDate: null, exitPrice: null, lastMarkPrice: null });
    expect(auditOpenPositions([p], cfg, day(20))).toEqual([]);
  });
});

describe("auditEntries", () => {
  it("flags an entry below the score deadband", () => {
    const p = position({ status: "OPEN", entryScore: 0.1, exitReason: null });
    expect(codes(auditEntries([p], cfg))).toContain("ENTRY_BELOW_DEADBAND");
  });

  it("flags an entry below the confidence floor", () => {
    const p = position({ status: "OPEN", confidence: 0.1, exitReason: null });
    expect(codes(auditEntries([p], cfg))).toContain("ENTRY_BELOW_CONFIDENCE");
  });

  it("accepts a well-formed entry", () => {
    expect(auditEntries([position({ status: "OPEN" })], cfg)).toEqual([]);
  });
});

describe("auditRunProvenance", () => {
  const withPricing = (pricing: PaperRunLog["pricing"]): PaperRunLog => ({ ...runLog([]), pricing });

  // The regression this whole audit exists for: `flags.liveQuotes` was declared,
  // documented and consumed but never written, and being optional its absence read as
  // "off" rather than "unknown". A run that can't say how it was priced must say so.
  it("warns when the run recorded no pricing provenance at all", () => {
    const f = auditRunProvenance(runLog([]));
    expect(f).toHaveLength(1);
    expect(f[0].code).toBe("RUN_PROVENANCE_MISSING");
    expect(f[0].severity).toBe("warn");
  });

  it("reports a fully live-priced run as info", () => {
    const f = auditRunProvenance(withPricing({ enabled: true, marketOpen: true, livePriced: 12, totalPriced: 12 }));
    expect(f[0].code).toBe("RUN_PRICING");
    expect(f[0].severity).toBe("info");
    expect(f[0].title).toContain("12/12");
    expect(f[0].detail).toContain("live tape");
  });

  // The case that actually bites: a partial overlay silently mixes two SESSIONS,
  // because a stored close is the previous session's.
  it("calls out a mixed run and points at the per-decision field", () => {
    const f = auditRunProvenance(withPricing({ enabled: true, marketOpen: true, livePriced: 9, totalPriced: 12 }));
    expect(f[0].detail).toContain("3 name(s) fell back");
    expect(f[0].detail).toContain("priceSource");
  });

  it("reports an all-close run without implying it was live", () => {
    const f = auditRunProvenance(withPricing({ enabled: true, marketOpen: false, livePriced: 0, totalPriced: 12 }));
    expect(f[0].detail).toContain("market closed");
    expect(f[0].detail).toContain("stored close");
  });

  it("distinguishes disabled from enabled-but-closed", () => {
    const f = auditRunProvenance(withPricing({ enabled: false, marketOpen: false, livePriced: 0, totalPriced: 12 }));
    expect(f[0].detail).toContain("Live quotes disabled");
  });

  // The convergence sweep submits its OWN entry orders off its OWN prices. Before the
  // sweep overlay it was the only order-submitting path still anchored to a two-session-
  // old close while everything else priced live — and it retries precisely the names
  // nothing else refreshed, so the bias landed where it did the most damage.
  it("reports the sweep's own pricing alongside the main path", () => {
    const f = auditRunProvenance(
      withPricing({ enabled: true, marketOpen: true, livePriced: 12, totalPriced: 12, sweepLivePriced: 3, sweepTotalPriced: 3 })
    );
    expect(f).toHaveLength(1);
    expect(f[0].detail).toContain("Convergence sweep: 3/3 live");
  });

  it("WARNS when the sweep priced stale while the main path priced live", () => {
    const f = auditRunProvenance(
      withPricing({ enabled: true, marketOpen: true, livePriced: 12, totalPriced: 12, sweepLivePriced: 0, sweepTotalPriced: 4 })
    );
    const warn = f.find((x) => x.code === "SWEEP_PRICED_STALE");
    expect(warn).toBeDefined();
    expect(warn!.severity).toBe("warn");
    expect(warn!.title).toContain("0/4");
  });

  it("does not warn when the sweep had no names to price", () => {
    const f = auditRunProvenance(
      withPricing({ enabled: true, marketOpen: true, livePriced: 12, totalPriced: 12, sweepLivePriced: 0, sweepTotalPriced: 0 })
    );
    expect(f.some((x) => x.code === "SWEEP_PRICED_STALE")).toBe(false);
  });

  it("does not warn when nothing was live-priced — that is the market-closed case, not a gap", () => {
    const f = auditRunProvenance(
      withPricing({ enabled: true, marketOpen: false, livePriced: 0, totalPriced: 12, sweepLivePriced: 0, sweepTotalPriced: 4 })
    );
    expect(f.some((x) => x.code === "SWEEP_PRICED_STALE")).toBe(false);
  });

  it("stays silent about the sweep on logs written before it recorded any", () => {
    const f = auditRunProvenance(withPricing({ enabled: true, marketOpen: true, livePriced: 12, totalPriced: 12 }));
    expect(f[0].detail).not.toContain("Convergence sweep");
    expect(f.some((x) => x.code === "SWEEP_PRICED_STALE")).toBe(false);
  });
});

describe("auditRiskBlocks", () => {
  const limits = { ...DEFAULT_RISK_LIMITS };
  const open = (over: Partial<DecisionRecord> = {}) =>
    decision({ action: { type: "OPEN", qty: 1, price: 100 }, ...over });
  const blocked = (reason: RiskBlockReason) =>
    open({ riskBlocked: true, riskBlockReason: reason });
  // MARK/CLOSE stand in for the names the book already held at run start.
  const holding = (n: number) =>
    Array.from({ length: n }, () => decision({ action: { type: "MARK", price: 100 } }));

  it("stays silent while some entries get through", () => {
    const found = auditRiskBlocks([blocked("MAX_POSITIONS"), open()], limits);
    expect(found).toEqual([]);
  });

  it("stays silent when the book wanted no entries at all", () => {
    expect(auditRiskBlocks(holding(3), limits)).toEqual([]);
  });

  it("warns when every entry is blocked but the book is within its cap", () => {
    const found = auditRiskBlocks([...holding(4), blocked("CLUSTER_CAP")], limits);
    expect(codes(found)).toEqual(["ENTRIES_ALL_RISK_BLOCKED"]);
    expect(found[0].severity).toBe("warn");
    expect(found[0].detail).toContain("CLUSTER_CAP");
    expect(found[0].refs).toMatchObject({ strategy: "COMBINED_RM", held: 4, blocked: 1 });
  });

  it("escalates to fail when the book holds more than maxPositions", () => {
    // Above the cap it can only drain — this is the COMBINED_RM lockout.
    const held = holding(limits.maxPositions + 3);
    const found = auditRiskBlocks([...held, blocked("MAX_POSITIONS")], limits);
    expect(found[0].severity).toBe("fail");
    expect(found[0].detail).toContain("ABOVE the cap");
    expect(found[0].refs).toMatchObject({ held: limits.maxPositions + 3 });
  });

  it("reports the dominant block reason", () => {
    const found = auditRiskBlocks(
      [blocked("GROSS_CAP"), blocked("MAX_POSITIONS"), blocked("MAX_POSITIONS")],
      limits
    );
    expect(found[0].detail).toContain("MAX_POSITIONS");
    expect(found[0].detail).not.toContain("GROSS_CAP");
  });

  it("ignores the pure books — the gate only applies to _RM", () => {
    const pure = decision({ strategy: "COMBINED", action: { type: "OPEN", qty: 1, price: 100 } });
    expect(auditRiskBlocks([pure], limits)).toEqual([]);
  });

  it("reports each blocked book separately", () => {
    const found = auditRiskBlocks(
      [blocked("MAX_POSITIONS"), open({ strategy: "SENTIMENT_RM", riskBlocked: true, riskBlockReason: "GROSS_CAP" })],
      limits
    );
    expect(found).toHaveLength(2);
    expect(found.map((f) => f.refs?.strategy)).toEqual(["COMBINED_RM", "SENTIMENT_RM"]);
  });
});

describe("auditTrackingError", () => {
  const sim = (...names: string[]) => names.map((ticker) => ({ ticker, qty: 5 }));

  it("is silent when the live book holds every trackable name", () => {
    const found = auditTrackingError({ simLong: sim("A", "B"), brokerSymbols: ["A", "B"], minCoverage: 0.7 });
    expect(found).toEqual([]);
  });

  it("warns on a small gap that still clears the threshold", () => {
    // 3 of 4 = 0.75, above 0.7.
    const found = auditTrackingError({
      simLong: sim("A", "B", "C", "D"),
      brokerSymbols: ["A", "B", "C"],
      minCoverage: 0.7,
    });
    expect(codes(found)).toEqual(["LIVE_TRACKING_ERROR"]);
    expect(found[0].severity).toBe("warn");
    expect(found[0].detail).toContain("D");
  });

  it("fails once coverage drops below the threshold", () => {
    // The observed state: 3 of 8 = 0.375.
    const found = auditTrackingError({
      simLong: sim("SCHW", "JNJ", "PM", "TMO", "UNH", "SNOW", "MA", "QQQ"),
      brokerSymbols: ["SCHW", "JNJ", "PM"],
      minCoverage: 0.7,
    });
    expect(found[0].severity).toBe("fail");
    expect(found[0].refs).toMatchObject({ coverage: 0.375, trackable: 8 });
  });

  it("excludes sub-share legs — whole-share sizing can never hold them", () => {
    // QQQ at 0.75 shares is granularity, not drift, so coverage stays 1/1.
    const found = auditTrackingError({
      simLong: [{ ticker: "A", qty: 5 }, { ticker: "QQQ", qty: 0.75 }],
      brokerSymbols: ["A"],
      minCoverage: 0.7,
    });
    expect(found).toEqual([]);
  });

  it("is silent when nothing is trackable at all", () => {
    const found = auditTrackingError({
      simLong: [{ ticker: "QQQ", qty: 0.4 }],
      brokerSymbols: [],
      minCoverage: 0.7,
    });
    expect(found).toEqual([]);
  });
});

describe("reconcileBroker", () => {
  const base = {
    brokerPositions: [],
    brokerOrders: [],
    simLong: [],
    submittedToday: [],
    brokerStopsEnabled: true,
  };

  it("is silent when the broker matches the sim book", () => {
    const found = reconcileBroker({
      ...base,
      brokerPositions: [{ symbol: "AAPL", qty: 10, avgEntryPrice: 100, currentPrice: 105 }],
      brokerOrders: [{ id: "o1", symbol: "AAPL", type: "stop", side: "sell", qty: 10 }],
      simLong: [{ ticker: "AAPL", qty: 10 }],
    });
    expect(found).toEqual([]);
  });

  it("flags an open position with no protective order as a failure", () => {
    const found = reconcileBroker({
      ...base,
      brokerPositions: [{ symbol: "AAPL", qty: 10, avgEntryPrice: 100, currentPrice: 105 }],
      simLong: [{ ticker: "AAPL", qty: 10 }],
    });
    const missing = found.find((f) => f.code === "BROKER_STOPS_MISSING");
    expect(missing?.severity).toBe("fail");
  });

  it("reports an unprotected sub-one-share stub as a warning, not a failure", () => {
    // No protective order can rest on it — Alpaca rejects a fractional stop — so this
    // must not sit in the same FAIL as a naked whole-share position, which a run CAN fix.
    const found = reconcileBroker({
      ...base,
      brokerPositions: [{ symbol: "JNJ", qty: 0.94, avgEntryPrice: 250, currentPrice: 273 }],
      simLong: [{ ticker: "JNJ", qty: 2.7 }],
    });
    const sub = found.find((f) => f.code === "BROKER_STOPS_SUBSHARE");
    expect(sub?.severity).toBe("warn");
    expect(sub?.detail).toContain("JNJ");
    expect(codes(found)).not.toContain("BROKER_STOPS_MISSING");
  });

  it("still fails a whole-share position when a sub-share stub is present too", () => {
    const found = reconcileBroker({
      ...base,
      brokerPositions: [
        { symbol: "JNJ", qty: 0.94, avgEntryPrice: 250, currentPrice: 273 },
        { symbol: "AAPL", qty: 10, avgEntryPrice: 100, currentPrice: 105 },
      ],
      simLong: [
        { ticker: "JNJ", qty: 2.7 },
        { ticker: "AAPL", qty: 10 },
      ],
    });
    const missing = found.find((f) => f.code === "BROKER_STOPS_MISSING");
    expect(missing?.severity).toBe("fail");
    expect(missing?.detail).toContain("AAPL");
    expect(missing?.detail).not.toContain("JNJ");
    expect(codes(found)).toContain("BROKER_STOPS_SUBSHARE");
  });

  it("does not demand a stop when broker stops are off", () => {
    const found = reconcileBroker({
      ...base,
      brokerStopsEnabled: false,
      brokerPositions: [{ symbol: "AAPL", qty: 10, avgEntryPrice: 100, currentPrice: 105 }],
      simLong: [{ ticker: "AAPL", qty: 10 }],
    });
    expect(codes(found)).not.toContain("BROKER_STOPS_MISSING");
  });

  it("flags a whole-share sim position the broker doesn't hold as a warning", () => {
    const found = reconcileBroker({ ...base, simLong: [{ ticker: "AAPL", qty: 10 }] });
    const missing = found.find((f) => f.code === "BROKER_POSITIONS_MISSING");
    expect(missing?.severity).toBe("warn");
    expect(codes(found)).not.toContain("BROKER_POSITIONS_SUBSHARE");
  });

  it("reports a sub-one-share sim position as info, not a warning", () => {
    const found = reconcileBroker({ ...base, simLong: [{ ticker: "AAPL", qty: 0.6 }] });
    const sub = found.find((f) => f.code === "BROKER_POSITIONS_SUBSHARE");
    expect(sub?.severity).toBe("info");
    expect(codes(found)).not.toContain("BROKER_POSITIONS_MISSING");
  });

  it("flags a broker position the sim book has exited", () => {
    const found = reconcileBroker({
      ...base,
      brokerStopsEnabled: false,
      brokerPositions: [{ symbol: "TSLA", qty: 5, avgEntryPrice: 200, currentPrice: 190 }],
    });
    expect(codes(found)).toContain("BROKER_POSITIONS_ORPHAN");
  });

  it("flags a protective order resting with no position", () => {
    const found = reconcileBroker({
      ...base,
      brokerOrders: [{ id: "o1", symbol: "NVDA", type: "trailing_stop", side: "sell", qty: 3 }],
    });
    const orphan = found.find((f) => f.code === "BROKER_STOPS_ORPHAN");
    expect(orphan?.detail).toContain("opens a short");
  });

  it("flags rejected orders and partial fills", () => {
    const found = reconcileBroker({
      ...base,
      submittedToday: [
        { ticker: "AAPL", side: "BUY", signal: "STRONG_BUY", status: "rejected", qty: 10, filledQty: 0, filledAvgPrice: null },
        { ticker: "MSFT", side: "BUY", signal: "BUY", status: "filled", qty: 10, filledQty: 4, filledAvgPrice: 300 },
      ],
    });
    expect(codes(found)).toContain("ORDER_NOT_EXECUTED");
    expect(codes(found)).toContain("ORDER_PARTIAL_FILL");
  });
});

describe("auditHealth", () => {
  const healthy: HealthInput = {
    universeSize: 100,
    estimatesToday: 100,
    sentimentsToday: 100,
    quantToday: 100,
    articlesToday: 50,
    dataWarningCounts: {},
    paperRanAt: new Date("2026-07-20T19:55:00Z"),
    marketClosedAt: new Date("2026-07-20T20:00:00Z"),
    paperErrors: [],
    missedTradingDays: [],
    alertsToday: [],
  };

  it("is silent on a healthy day", () => {
    expect(auditHealth(healthy)).toEqual([]);
  });

  it("fails when no estimates were produced", () => {
    const found = auditHealth({ ...healthy, estimatesToday: 0 });
    expect(found.find((f) => f.code === "NO_ESTIMATES")?.severity).toBe("fail");
  });

  it("warns when coverage is partial", () => {
    expect(codes(auditHealth({ ...healthy, estimatesToday: 20 }))).toContain("PARTIAL_ESTIMATES");
  });

  it("fails when the paper stage never ran", () => {
    const found = auditHealth({ ...healthy, paperRanAt: null });
    expect(found.find((f) => f.code === "PAPER_DID_NOT_RUN")?.severity).toBe("fail");
  });

  it("warns when the paper stage ran after the close", () => {
    const found = auditHealth({ ...healthy, paperRanAt: new Date("2026-07-20T20:40:00Z") });
    const late = found.find((f) => f.code === "PAPER_RAN_AFTER_CLOSE");
    expect(late?.title).toContain("40 min after the close");
  });

  it("warns when the paper stage ran far before the close", () => {
    expect(codes(auditHealth({ ...healthy, paperRanAt: new Date("2026-07-20T18:00:00Z") }))).toContain("PAPER_RAN_EARLY");
  });

  it("fails on missed trading days", () => {
    const found = auditHealth({ ...healthy, missedTradingDays: ["2026-07-16", "2026-07-17"] });
    const missed = found.find((f) => f.code === "MISSED_TRADING_DAYS");
    expect(missed?.severity).toBe("fail");
    expect(missed?.detail).toContain("2026-07-16");
  });

  it("escalates a widespread data warning above an isolated one", () => {
    const widespread = auditHealth({ ...healthy, dataWarningCounts: { stale_price: 60 } });
    const isolated = auditHealth({ ...healthy, dataWarningCounts: { stale_price: 2 } });
    expect(widespread.find((f) => f.code === "DATA_WARNING")?.severity).toBe("warn");
    expect(isolated.find((f) => f.code === "DATA_WARNING")?.severity).toBe("info");
  });

  it("keeps a priced-in market condition as info even when widespread", () => {
    const found = auditHealth({
      ...healthy,
      dataWarningCounts: { "Signal disagreement between sentiment and quant": 60 },
    });
    const f = found.find((x) => x.code === "DATA_WARNING");
    expect(f?.severity).toBe("info");
    expect(f?.detail).toContain("market condition");
    expect(f?.detail).not.toContain("degraded inputs");
  });

  it("still warns on widespread genuine input degradation", () => {
    const found = auditHealth({ ...healthy, dataWarningCounts: { "No price data — sentiment only": 60 } });
    expect(found.find((x) => x.code === "DATA_WARNING")?.severity).toBe("warn");
  });

  it("treats carried-forward sentiment as a degraded input, not a market condition", () => {
    const found = auditHealth({ ...healthy, dataWarningCounts: { [SENTIMENT_CARRIED_FORWARD_WARNING]: 60 } });
    expect(found.find((x) => x.code === "DATA_WARNING")?.severity).toBe("warn");
  });

  describe("LLM_FAILURES", () => {
    it("stays silent with no failed calls, and when the input is absent", () => {
      expect(codes(auditHealth({ ...healthy, sentimentFailures: { calls: 0, stocksWithoutReading: 0 } }))).not.toContain("LLM_FAILURES");
      expect(codes(auditHealth(healthy))).not.toContain("LLM_FAILURES");
    });

    it("reports a thin tail of failures as info", () => {
      const f = auditHealth({ ...healthy, sentimentFailures: { calls: 6, stocksWithoutReading: 3 } }).find((x) => x.code === "LLM_FAILURES");
      expect(f?.severity).toBe("info");
      expect(f?.title).toContain("3 of 100 stocks");
    });

    it("warns once a tenth of the universe ended the day with no reading", () => {
      // The weeks of 2026-08-31 and 09-07 ran at ~two thirds of the universe and nothing
      // in the review could see it, because the failures were stored as NEUTRAL reads.
      const f = auditHealth({ ...healthy, sentimentFailures: { calls: 140, stocksWithoutReading: 66 } }).find((x) => x.code === "LLM_FAILURES");
      expect(f?.severity).toBe("warn");
      expect(f?.detail).toContain("not");
      expect(f?.refs).toMatchObject({ calls: 140, stocksWithoutReading: 66, universeSize: 100 });
    });

    it("is an operational finding the improvement agent leaves alone", () => {
      expect(NON_CODE_CODES.has("LLM_FAILURES")).toBe(true);
    });
  });

  it("surfaces account-health alerts and ignores watchlist ones", () => {
    const found = auditHealth({
      ...healthy,
      alertsToday: [
        { type: "ACCOUNT_DRAWDOWN", title: "Drawdown 12%" },
        { type: "SIGNAL_CHANGE", title: "AAPL upgraded" },
      ],
    });
    expect(found).toHaveLength(1);
    expect(found[0].title).toContain("Drawdown 12%");
  });

  it("reports stage errors, carrying the raw message as evidence", () => {
    const found = auditHealth({ ...healthy, paperErrors: ["Alpaca order failed for AAPL"] });
    expect(found.find((f) => f.code === "BROKER_API_ERROR")?.detail).toContain("Alpaca order failed for AAPL");
  });
});

describe("classifyStageError / auditStageErrors", () => {
  // The exact 403 body Alpaca returns when a sell is submitted while a resting stop
  // still holds the shares — the failure that ran unfixed for weeks because the whole
  // stage-error bucket was excluded from the improvement agent.
  const rejected = (t: string) =>
    `Alpaca broker action failed for ${t}: Error: Alpaca order error: 403 — {"available":"0","code":40310000,"existing_qty":"5"}`;

  it("classifies a 4xx order rejection as a code bug, not an API blip", () => {
    expect(classifyStageError(rejected("PM"))).toBe("BROKER_ORDER_REJECTED");
  });

  it("classifies an unknown symbol from the quote feed", () => {
    expect(classifyStageError('Alpaca latest-trades error: 400 — {"message":"invalid symbol: BRK-B"}')).toBe(
      "QUOTE_SYMBOL_INVALID"
    );
  });

  it("treats a rate-limited order as transient, not a rejection of its contents", () => {
    expect(classifyStageError("Alpaca order error: 429 — slow down")).toBe("BROKER_API_ERROR");
  });

  it("classifies 5xx and transport failures as API errors", () => {
    expect(classifyStageError("Alpaca trading error: 502 — bad gateway")).toBe("BROKER_API_ERROR");
    expect(classifyStageError("Alpaca open-orders fetch failed: ECONNRESET")).toBe("BROKER_API_ERROR");
  });

  it("routes an unsettled cancel to the operator, not to the improvement agent", () => {
    // cancelOrder throws this when the broker never confirms a cancel settled. It is a
    // broker-liveness condition, not a bad request — BROKER_ORDER_REJECTED would send
    // the agent to rewrite order-construction code that is already correct. The wording
    // must keep avoiding the literal "order error: 4xx" that the rejection test matches.
    const msg =
      "Alpaca broker action failed for VRTX: Error: Alpaca cancel did not settle: " +
      "efb7523f-6e86-4b6a-bf0e-8abc98455171 still working after 5 checks — shares may still be held";
    expect(classifyStageError(msg)).toBe("BROKER_API_ERROR");
  });

  it("falls back to the catch-all for anything unrecognized", () => {
    expect(classifyStageError("Orphan-exit sold XYZ but found no Stock row to record it")).toBe("STAGE_ERROR");
  });

  it("emits ONE finding per class, listing every affected ticker", () => {
    const found = auditStageErrors([rejected("PM"), rejected("RTX"), rejected("VZ"), "Alpaca trading error: 502 — x"]);
    expect(found).toHaveLength(2);
    const rej = found.find((f) => f.code === "BROKER_ORDER_REJECTED")!;
    expect(rej.severity).toBe("fail");
    expect(rej.refs).toMatchObject({ count: 3, tickers: "PM,RTX,VZ" });
  });

  it("caps the evidence so a stage failing on every name can't flood the report", () => {
    const found = auditStageErrors(Array.from({ length: 20 }, (_, i) => rejected(`T${i}`)));
    expect(found).toHaveLength(1);
    expect(found[0].detail).toContain("+12 more");
  });

  it("emits nothing when the stage reported no errors", () => {
    expect(auditStageErrors([])).toEqual([]);
  });
});

describe("summarizeStrategies", () => {
  const trade = (over: Partial<ClosedTradeStat> = {}): ClosedTradeStat => ({
    strategy: "COMBINED_RM" as Strategy,
    exitReason: "STOP",
    realizedPnl: -50,
    returnPct: -0.05,
    holdDays: 5,
    exitDate: day(20),
    ...over,
  });

  it("rolls up hit rate, payoff and hold time per book", () => {
    const stats = summarizeStrategies([
      trade({ realizedPnl: 100, exitReason: "TRAIL", holdDays: 10 }),
      trade({ realizedPnl: 100, exitReason: "TRAIL", holdDays: 10 }),
      trade({ realizedPnl: -50, exitReason: "STOP", holdDays: 4 }),
      trade({ realizedPnl: -50, exitReason: "STOP", holdDays: 4 }),
    ]);
    expect(stats).toHaveLength(1);
    const s = stats[0];
    expect(s.closed).toBe(4);
    expect(s.hitRate).toBe(0.5);
    expect(s.avgWin).toBe(100);
    expect(s.avgLoss).toBe(-50);
    expect(s.payoff).toBe(2);
    expect(s.avgHoldDays).toBe(7);
    expect(s.totalPnl).toBe(100);
    expect(s.exitMix.TRAIL.count).toBe(2);
    expect(s.exitMix.TRAIL.hitRate).toBe(1);
    expect(s.exitMix.STOP.hitRate).toBe(0);
  });

  it("buckets unrecorded exit reasons separately", () => {
    const stats = summarizeStrategies([trade({ exitReason: null })]);
    expect(stats[0].exitMix.UNRECORDED.count).toBe(1);
  });

  it("splits books apart", () => {
    const stats = summarizeStrategies([trade(), trade({ strategy: "QUANT_RM" as Strategy })]);
    expect(stats.map((s) => s.strategy)).toEqual(["COMBINED_RM", "QUANT_RM"]);
  });
});

describe("tuningSignals", () => {
  const many = (n: number, over: Partial<ClosedTradeStat>): ClosedTradeStat[] =>
    Array.from({ length: n }, () => ({
      strategy: "COMBINED_RM" as Strategy,
      exitReason: "STOP",
      realizedPnl: -50,
      returnPct: -0.05,
      holdDays: 5,
      exitDate: day(20),
      ...over,
    }));

  it("stays quiet below the minimum sample", () => {
    const stats = summarizeStrategies(many(4, { exitReason: "TIME", realizedPnl: -10 }));
    expect(tuningSignals(stats, DEFAULT_RISK_CONFIG)).toEqual([]);
  });

  it("flags time stops that mostly close losers", () => {
    const stats = summarizeStrategies([
      ...many(9, { exitReason: "TIME", realizedPnl: -10 }),
      ...many(3, { exitReason: "TRAIL", realizedPnl: 40 }),
    ]);
    const found = tuningSignals(stats, DEFAULT_RISK_CONFIG);
    const tune = found.find((f) => f.code === "TUNE_TIME_STOP");
    expect(tune?.severity).toBe("info");
    expect(tune?.refs?.knob).toBe("timeStopRuns");
    // The limit is the setting, not the number of trades that hit it (9 here).
    expect(tune?.detail).toContain(`${DEFAULT_RISK_CONFIG.timeStopRuns}-day time limit`);
  });

  it("flags a stop distance that dominates the exit mix", () => {
    const stats = summarizeStrategies([
      ...many(10, { exitReason: "STOP", realizedPnl: -50 }),
      ...many(2, { exitReason: "TRAIL", realizedPnl: 60 }),
    ]);
    const tune = tuningSignals(stats, DEFAULT_RISK_CONFIG).find((f) => f.code === "TUNE_STOP_DISTANCE");
    expect(tune?.refs?.knob).toBe("atrStopMult");
  });

  it("reports negative expectancy", () => {
    const stats = summarizeStrategies([
      ...many(3, { exitReason: "TRAIL", realizedPnl: 10 }),
      ...many(9, { exitReason: "STOP", realizedPnl: -50 }),
    ]);
    expect(codes(tuningSignals(stats, DEFAULT_RISK_CONFIG))).toContain("NEGATIVE_EXPECTANCY");
  });

  it("never raises anything above info — tuning is not a bug", () => {
    const stats = summarizeStrategies([
      ...many(10, { exitReason: "STOP", realizedPnl: -50 }),
      ...many(2, { exitReason: "TRAIL", realizedPnl: 60 }),
    ]);
    expect(tuningSignals(stats, DEFAULT_RISK_CONFIG).every((f) => f.severity === "info")).toBe(true);
  });
});

describe("overallStatus / rankFindings", () => {
  const f = (severity: Finding["severity"], code: string): Finding => ({
    severity,
    code,
    title: code,
    detail: code,
  });

  it("takes the worst severity", () => {
    expect(overallStatus([])).toBe("OK");
    expect(overallStatus([f("info", "A")])).toBe("OK");
    expect(overallStatus([f("info", "A"), f("warn", "B")])).toBe("WARN");
    expect(overallStatus([f("warn", "B"), f("fail", "C")])).toBe("FAIL");
  });

  it("ranks failures first and is stable by code", () => {
    const ranked = rankFindings([f("info", "Z"), f("fail", "B"), f("warn", "M"), f("fail", "A")]);
    expect(ranked.map((r) => r.code)).toEqual(["A", "B", "M", "Z"]);
  });
});

describe("auditBarFreshness", () => {
  // A Monday, so Friday's bar is 1 session back and Wednesday's is 3.
  const monday = new Date("2026-08-24T00:00:00.000Z");
  const stock = (ticker: string, lastBar: string | null) => ({
    ticker,
    lastBar: lastBar ? new Date(`${lastBar}T00:00:00.000Z`) : null,
  });

  it("stays silent when the universe is fresh", () => {
    const stocks = Array.from({ length: 10 }, (_, i) => stock(`S${i}`, "2026-08-21"));
    expect(auditBarFreshness(stocks, monday)).toEqual([]);
  });

  it("tolerates a long weekend plus one holiday", () => {
    // Thursday's bar on Monday = 2 sessions (Fri, Mon) — under the threshold.
    const stocks = Array.from({ length: 10 }, (_, i) => stock(`S${i}`, "2026-08-20"));
    expect(auditBarFreshness(stocks, monday)).toEqual([]);
  });

  it("stays silent when staleness is isolated to a few names", () => {
    const stocks = [
      stock("DEAD", null),
      ...Array.from({ length: 9 }, (_, i) => stock(`S${i}`, "2026-08-21")),
    ];
    expect(auditBarFreshness(stocks, monday)).toEqual([]);
  });

  it("fires when a fifth of the universe has stale or missing bars", () => {
    // The Tiingo-defect shape: fetches succeed, every bar rejected, last bar a week old.
    const stocks = [
      ...Array.from({ length: 4 }, (_, i) => stock(`STALE${i}`, "2026-08-17")),
      ...Array.from({ length: 6 }, (_, i) => stock(`OK${i}`, "2026-08-21")),
    ];
    const out = auditBarFreshness(stocks, monday);
    expect(out).toHaveLength(1);
    expect(out[0].code).toBe("PRICE_BARS_STALE");
    expect(out[0].severity).toBe("warn");
    expect(out[0].refs).toMatchObject({ stale: 4, total: 10 });
  });

  it("counts a name with no bars at all as stale", () => {
    const stocks = [
      ...Array.from({ length: 3 }, (_, i) => stock(`NONE${i}`, null)),
      ...Array.from({ length: 7 }, (_, i) => stock(`OK${i}`, "2026-08-21")),
    ];
    const out = auditBarFreshness(stocks, monday);
    expect(out).toHaveLength(1);
    expect(out[0].refs).toMatchObject({ stale: 3 });
  });

  it("returns nothing for an empty universe", () => {
    expect(auditBarFreshness([], monday)).toEqual([]);
  });
});

describe("auditCorporateActions", () => {
  it("fires on a split-shaped drop (the CRWD 4:1 shape)", () => {
    const out = auditCorporateActions([{ ticker: "CRWD", prevPrice: 775.92, curPrice: 193.98 }]);
    expect(out).toHaveLength(1);
    expect(out[0].code).toBe("CORPORATE_ACTION_SUSPECT");
    expect(out[0].severity).toBe("warn");
    expect(out[0].refs).toMatchObject({ ticker: "CRWD", ratio: 0.25 });
  });

  it("fires on a reverse-split-shaped jump", () => {
    const out = auditCorporateActions([{ ticker: "RS", prevPrice: 10, curPrice: 50 }]);
    expect(out).toHaveLength(1);
  });

  it("stays quiet on large but plausible market moves", () => {
    expect(auditCorporateActions([{ ticker: "BIO", prevPrice: 100, curPrice: 65 }])).toEqual([]);
    expect(auditCorporateActions([{ ticker: "MEME", prevPrice: 100, curPrice: 160 }])).toEqual([]);
  });

  it("stays quiet at the boundary itself", () => {
    expect(auditCorporateActions([{ ticker: "EDGE", prevPrice: 100, curPrice: 60 }])).toEqual([]);
  });

  it("skips unusable prices instead of dividing by them", () => {
    expect(
      auditCorporateActions([
        { ticker: "ZERO", prevPrice: 0, curPrice: 100 },
        { ticker: "NEG", prevPrice: -5, curPrice: 100 },
        { ticker: "NAN", prevPrice: NaN, curPrice: 100 },
      ])
    ).toEqual([]);
  });
});
