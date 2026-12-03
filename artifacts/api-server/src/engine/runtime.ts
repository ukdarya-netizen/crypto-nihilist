/**
 * Crypto Nihilist engine.
 *
 * Every 30 minutes, ~20 s after the 30m bar closes:
 *   1. refresh candles of every BingX perpetual (CoinGlass, closed bars only);
 *   2. advance open virtual trades on the new 30m bars;
 *   3. evaluate the setups whose lower timeframe just closed a bar:
 *      {4h, 1d} order block × {30m, 1h} CHoCH × {long, short}.
 *      Only a signal on the bar that has just closed opens a trade; after a
 *      pause nothing is opened late.
 * Every evaluated CHoCH inside a higher-timeframe block is written to
 * `nh_decisions` (accepted or the rejection reason).
 * Signals go to the dashboard only (owner decision, Telegram later).
 */
import { pool } from "@workspace/db";
import { INTERVAL_MS, type Interval } from "./candles";
import {
  captureSnapshot, ensureSnapshotTable, logSnapshotBackfillFailure, startSnapshotBackfill,
} from "../stats/snapshots";
import { removeDuplicateSignals } from "../stats/dedupe";
import { evaluateSetups, type HtfInterval, type SetupCandidate, type SetupSignal } from "./setups";
import { trackRejections } from "./rejections";
import { enqueueSignal, startTradingRelay } from "../lib/trading-relay";
import { BTC_STOP_EXTRA_PCT, BTC_TARGETS_R, BTC_TARGETS_SOURCE, COMBOS, MAX_HOLD_MS, PARTIAL_AT_PCT, PCT_TARGETS_SOURCE, btcTargets, isBtc, partialPrice } from "./config";
import { openTrade } from "./trade";
import { BREAKEVEN_AT_PCT, LIVE_SETUPS, OB_MIN_DISPLACEMENT_ATR, SHORT_MIN_MARKET_SHORTS_24H, entryFilter } from "./config";
import { chochBarMetrics } from "./choch-bar";
import { insertEvent, startTracker } from "./tracker";
import { startTelegram } from "../telegram/telegram";
import { backfill, book, loadFromDb, needsBackfill, pruneDb, refresh } from "../market/candleStore";
import { getUniverse, setScanBusy, type UniverseSymbol } from "../market/coinglass";
import { waitForEngineLease } from "../ops/lease";
import { logger } from "../lib/logger";
import { marketMetrics } from "./metrics";
import { shortUptrend } from "./short-uptrend";
import { longZoneVolume, widenShortStop } from "./entry-rules-1117";
import { longBreakStrength, shortDailyTrend } from "./entry-rules-1126";
import { binanceLongPct, shortCrowdLong } from "./entry-rules-1203";

/** LTF bars walked per evaluation (enough for the LTF structure to settle). */
const LTF_WINDOW = 400;
/** Minimum history before a symbol is evaluated. */
const MIN_BARS: Record<Interval, number> = { "5m": 0, "30m": 200, "1h": 200, "4h": 60, "1d": 30 };
const CYCLE_DELAY_MS = 20_000;
const UNIVERSE_REFRESH_MS = 24 * 60 * 60_000;

export type EngineStatus = {
  startedAt: number;
  leaseAcquired: boolean;
  universe: number;
  ready: number;
  backfillPending: number;
  lastCycleAt: number | null;
  lastCycleBar: number | null;
  lastCycleMs: number | null;
  lastCycleRefreshFailed: number;
  lastCycleSignals: number;
  lastCycleDecisions: number;
  lastError: string | null;
  /** Where startup is: lease -> universe -> loading_db -> running. */
  phase: string;
  /** Symbols whose stored candles have been loaded from the DB. */
  loadedFromDb: number;
  /** The scan running now (null between scans). */
  cycle: { bar: number; startedAt: number; stage: "refresh" | "late_retry" | "evaluate"; done: number; total: number } | null;
};

export type CycleRecord = {
  bar: number; startedAt: number; finishedAt: number; ms: number; checked: number; refreshFailed: number;
  lateRetries: number; candidates: number; signals: number; decisions: number; error: string | null;
};
export type Candidate = SetupCandidate & { symbol: string; htf: string; ltf: string; updatedAt: number };

const CYCLE_LOG_SIZE = 96; // two days of 30-minute scans
let cycleLog: CycleRecord[] = [];
/** symbol:htf:ltf -> blocks price is reacting from, from the last evaluation. */
const candidateMap = new Map<string, Candidate[]>();
export const scannerView = () => ({
  cycles: [...cycleLog].reverse(),
  candidates: [...candidateMap.values()].flat().sort((a, b) => b.lastTouchAt - a.lastTouchAt),
});

const status: EngineStatus = {
  startedAt: Date.now(), leaseAcquired: false, universe: 0, ready: 0, backfillPending: 0,
  phase: "lease", loadedFromDb: 0, cycle: null,
  lastCycleAt: null, lastCycleBar: null, lastCycleMs: null, lastCycleRefreshFailed: 0,
  lastCycleSignals: 0, lastCycleDecisions: 0, lastError: null,
};
export const engineStatus = (): EngineStatus => ({ ...status });

let universe: UniverseSymbol[] = [];
let universeAt = 0;
const ready = new Set<string>();

async function saveState(key: string, value: unknown): Promise<void> {
  await pool.query(
    `INSERT INTO nh_state (key, value, updated_at) VALUES ($1, $2, now())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
    [key, JSON.stringify(value)],
  );
}

async function loadState<T>(key: string): Promise<T | null> {
  const { rows } = await pool.query<{ value: T }>("SELECT value FROM nh_state WHERE key = $1", [key]);
  return rows[0]?.value ?? null;
}

async function refreshUniverse(now: number): Promise<void> {
  if (universe.length && now - universeAt < UNIVERSE_REFRESH_MS) return;
  const fresh = await getUniverse();
  if (fresh) {
    universe = fresh;
    universeAt = now;
    await saveState("universe", fresh);
  } else if (!universe.length) {
    universe = (await loadState<UniverseSymbol[]>("universe")) ?? [];
    logger.warn({ cached: universe.length }, "nihilist: universe request failed — using the stored list");
  }
  status.universe = universe.length;
}

function hasHistory(symbol: string): boolean {
  const b = book(symbol);
  return (Object.keys(MIN_BARS) as Interval[]).every((i) => b[i].length >= MIN_BARS[i]);
}

/** Background deep backfill; never blocks a cycle. */
async function backfillLoop(): Promise<void> {
  for (;;) {
    const pending = universe.filter((s) => needsBackfill(s.instrumentId));
    status.backfillPending = pending.length;
    for (const s of pending) {
      try {
        await backfill(s.instrumentId);
      } catch (err) {
        logger.warn({ err, symbol: s.instrumentId }, "nihilist: backfill failed");
      }
      if (hasHistory(s.instrumentId)) ready.add(s.instrumentId);
      status.backfillPending = Math.max(0, status.backfillPending - 1);
    }
    status.ready = ready.size;
    await new Promise((r) => setTimeout(r, 60_000));
  }
}

async function recordDecision(
  symbol: string, setup: string, barTime: number, decision: "accepted" | "rejected" | "skipped",
  reason: string | null, blockId: string, details: Record<string, unknown>,
): Promise<void> {
  await pool.query(
    `INSERT INTO nh_decisions (symbol, setup, bar_time, decision, reason, block_id, details)
     VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT DO NOTHING`,
    [symbol, setup, barTime, decision, reason, blockId, JSON.stringify(details)],
  );
}

/**
 * One trade per coin and direction. Several setups often fire on the same
 * move (OB 4h and 1D, break 30m and 1h at the hour): that used to open the
 * same trade two or three times (duplicates in Telegram and in the stats).
 * When they fire together the highest-priority setup opens and records the
 * others as its confluence; while a trade is open, the coin is busy.
 */
export const SETUP_PRIORITY = ["1d_1h", "1d_30m", "4h_1h", "4h_30m"];
const priorityOf = (setup: string) => SETUP_PRIORITY.indexOf(setup.replace(/_(long|short)$/, ""));

type OpenResult = "opened" | "busy" | "filtered" | "conflict";

/**
 * Shorts over the whole market in the 24 h up to `at` (owner 2026-11-14): published shorts plus coins whose short
 * this rule rejected (otherwise the rule would feed on itself: fewer published shorts → more rejected).
 */
export async function marketShorts24hAt(at: number): Promise<number> {
  const from = new Date(at - 24 * 3_600_000), to = new Date(at);
  const r = await pool.query<{ n: string }>(
    `SELECT count(*) AS n FROM (
       SELECT 's' || id::text AS k FROM nh_signals WHERE side = 'short' AND opened_at > $1 AND opened_at <= $2
       UNION
       SELECT DISTINCT 'r' || symbol AS k FROM nh_decisions WHERE reason = 'entry_filter:isolated_short' AND created_at > $1 AND created_at <= $2
     ) x`, [from, to]);
  return Number(r.rows[0]?.n ?? 0);
}

async function openSignal(symbol: string, s: SetupSignal, confluence: string[] = [s.setup], chochBar: Record<string, number | null> | null = null): Promise<OpenResult> {
  const busy = await pool.query<{ id: number; setup: string }>(
    "SELECT id, setup FROM nh_signals WHERE status = 'open' AND symbol = $1 AND side = $2 LIMIT 1", [symbol, s.side],
  );
  if (busy.rowCount) {
    await recordDecision(symbol, s.setup, s.barTime, "skipped", "open_signal_same_symbol", s.block.id,
      { ...signalDetails(s), openSignalId: busy.rows[0].id, openSetup: busy.rows[0].setup });
    return "busy";
  }
  // No isolated short (owner 2026-11-14): fewer than 13 other shorts over the market in the last 24 h → not opened.
  if (s.side === "short") {
    const marketShorts24h = await marketShorts24hAt(s.signalAt);
    if (marketShorts24h < SHORT_MIN_MARKET_SHORTS_24H) {
      await recordDecision(symbol, s.setup, s.barTime, "rejected", "entry_filter:isolated_short", s.block.id,
        { ...signalDetails(s), marketShorts24h, chochBar });
      return "filtered";
    }
    // No short on a coin whose own daily trend is up (owner 2026-11-26): +DI(14) above −DI(14) on its closed 1D candles.
    const b = book(symbol);
    const dt = shortDailyTrend(b["1d"], s.signalAt);
    if (dt.block) {
      await recordDecision(symbol, s.setup, s.barTime, "rejected", "entry_filter:short_daily_uptrend", s.block.id,
        { ...signalDetails(s), dailyTrend: dt, chochBar });
      return "filtered";
    }
    // No short into a rising 4h (owner 2026-11-15): above the Ichimoku cloud on 4h and ADX 4h ≥ 25 or a buyer on 1h in 6 h.
    const up = await shortUptrend(symbol, s, b["4h"], b["1h"]);
    if (up.block) {
      await recordDecision(symbol, s.setup, s.barTime, "rejected", "entry_filter:short_uptrend_4h", s.block.id,
        { ...signalDetails(s), shortUptrend: up, chochBar });
      return "filtered";
    }
    // No short when the crowd is heavily long on the coin (owner 2026-12-03): more than 75% of Binance accounts long.
    const ls = await binanceLongPct(symbol, s.signalAt);
    const crowd = shortCrowdLong(ls.longPct, ls.barAt);
    if (crowd.block) {
      await recordDecision(symbol, s.setup, s.barTime, "rejected", "entry_filter:short_crowd_long", s.block.id,
        { ...signalDetails(s), crowdLong: crowd, chochBar });
      return "filtered";
    }
  }
  // Entry filter (owner 2026-11-02, longs only): a long that fails is not
  // opened at all; the rejection and its reason go to nh_decisions.
  const filter = entryFilter({
    side: s.side, riskPct: s.riskPct, entry: s.entry, blockTop: s.block.top, blockBottom: s.block.bottom,
    signalAt: s.signalAt, blockCreatedAt: s.block.createdAt, blockTime: s.block.time,
    // Same ATR % as the recorded metric atrpct_1h (closed 1H candles at the signal).
    atrPct1h: s.side === "long" ? (marketMetrics(book(symbol), s.signalAt).atrpct_1h as number | null) ?? null : null,
  });
  if (!filter.pass) {
    await recordDecision(symbol, s.setup, s.barTime, "rejected", `entry_filter:${filter.reason}`, s.block.id,
      { ...signalDetails(s), entryFilter: filter, chochBar });
    return "filtered";
  }
  // Owner 2026-11-26: a long only on a strong break — the break (CHoCH) candle's range at least 3% (no data = no long).
  if (s.side === "long" && !isBtc(symbol)) {
    const bs = longBreakStrength(chochBar);
    if (!bs.pass) {
      await recordDecision(symbol, s.setup, s.barTime, "rejected", "entry_filter:long_weak_break", s.block.id,
        { ...signalDetails(s), entryFilter: filter, breakStrength: bs, chochBar });
      return "filtered";
    }
  }
  // Owner 2026-11-17: a long only with a bright Lucy's VSA bar in the block (first touch → entry, closed 1h).
  if (s.side === "long" && !isBtc(symbol)) {
    const zv = await longZoneVolume(symbol, s, book(symbol)["1h"]);
    if (!zv.pass) {
      await recordDecision(symbol, s.setup, s.barTime, "rejected", zv.volume === "missing" ? "entry_filter:long_zone_volume_missing" : "entry_filter:long_no_zone_volume", s.block.id,
        { ...signalDetails(s), entryFilter: filter, zoneVolume: zv, chochBar });
      return "filtered";
    }
  }
  // Owner 2026-11-17: the short's stop 2 × ATR(14) 1h further (the same ATR % as the long filter's).
  if (s.side === "short" && !isBtc(symbol)) {
    const w = widenShortStop(s, (marketMetrics(book(symbol), s.signalAt).atrpct_1h as number | null) ?? null);
    chochBar = { ...(chochBar ?? {}), stopBase: w.stopBase };
    s = { ...s, stop: w.stop, riskPct: w.riskPct };
  }
  // BTC (owner 2026-11-10): BTC Bullet's management — TP 1 at 1.5R (50%, stop to entry), TP 2 at 3R. No new BTC
  // signals since 2026-11-13 (never evaluated); kept for BTC trades opened before.
  const btc = isBtc(symbol);
  const [btcTp1, btcTp2] = btcTargets(s.side, s.entry, s.stop);
  const trade = btc
    ? openTrade({
      side: s.side, entry: s.entry, stop: s.stop, tp1: btcTp1, openedAt: s.signalAt, maxHoldMs: MAX_HOLD_MS[s.htf],
      breakevenAtPct: null, takeProfit: true, takeAtPct: null, takePrice: btcTp2, trailing: false,
    })
    : openTrade({
      // Owner 2026-11-10: Б.У. +5%, TP 1 = 50% at +10%, trailing from +15% (no full take).
      side: s.side, entry: s.entry, stop: s.stop, tp1: partialPrice(s.side, s.entry),
      openedAt: s.signalAt, maxHoldMs: MAX_HOLD_MS[s.htf], breakevenAtPct: BREAKEVEN_AT_PCT,
      takeProfit: true, takeAtPct: null,
    });
  const targetsSource = btc ? BTC_TARGETS_SOURCE : PCT_TARGETS_SOURCE;
  const live = LIVE_SETUPS.has(s.setup);
  const inserted = await pool.query<{ id: number }>(
    `INSERT INTO nh_signals (symbol, setup, htf, ltf, side, block_id, block_top, block_bottom, block_scope,
       bar_time, entry, stop, tp1, tp2, risk_pct, rr1, targets_source, opened_at, expires_at, details,
       live, current_stop)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22)
     ON CONFLICT DO NOTHING RETURNING id`,
    [
      symbol, s.setup, s.htf, s.ltf, s.side, s.block.id, s.block.top, s.block.bottom, s.block.scope,
      s.barTime, s.entry, s.stop, btc ? btcTp1 : trade.tp1, btc ? btcTp2 : s.tp2, s.riskPct, btc ? BTC_TARGETS_R[0] : PARTIAL_AT_PCT / s.riskPct, targetsSource,
      new Date(trade.openedAt), new Date(trade.expiresAt), JSON.stringify({ ...signalDetails(s), confluenceSetups: confluence, entryFilter: filter, chochBar }),
      live, s.stop,
    ],
  );
  await recordDecision(symbol, s.setup, s.barTime, "accepted", null, s.block.id, { ...signalDetails(s), entryFilter: filter, chochBar });
  const id = inserted.rows[0]?.id;
  if (id === undefined) return "conflict";
  // Trading bot (owner 2026-11-02): live signals only; never blocks the signal.
  if (live) {
    void enqueueSignal({ id, symbol, side: s.side, setup: s.setup, htf: s.htf, entry: s.entry, stop: s.stop, signalAt: s.signalAt, btcTargets: btc ? [btcTp1, btcTp2] : null })
      .catch((err) => logger.warn({ err, id }, "nihilist: trading signal not queued"));
  }
  await captureSnapshot(id, {
    symbol, side: s.side, htf: s.htf, ltf: s.ltf, entry: s.entry, stop: s.stop, tp1: s.tp1,
    riskPct: s.riskPct, rr1: s.rr1, blockTop: s.block.top, blockBottom: s.block.bottom, blockScope: s.block.scope,
    blockTime: s.block.time, blockCreatedAt: s.block.createdAt, firstTouchAt: s.firstTouchAt, lastTouchAt: s.lastTouchAt,
    htfSwingTrend: s.htfSwingTrend, htfInternalTrend: s.htfInternalTrend, ltfAtr: s.ltfAtr,
    ob: s.ob, confluenceSetups: confluence, targetsSource: s.targetsSource, signalAt: s.signalAt, chochBar,
  });
  await insertEvent(id, `${id}:opened`, "opened", s.entry, signalDetails(s), s.signalAt);
  return "opened";
}

function signalDetails(s: SetupSignal): Record<string, unknown> {
  return {
    entry: s.entry, stop: s.stop, tp1: s.tp1, tp2: s.tp2, riskPct: s.riskPct, rr1: s.rr1, rr2: s.rr2,
    targetsSource: s.targetsSource, blockScope: s.block.scope, blockTop: s.block.top, blockBottom: s.block.bottom,
    blockTime: s.block.time, blockCreatedAt: s.block.createdAt, firstTouchAt: s.firstTouchAt,
    lastTouchAt: s.lastTouchAt, extreme: s.extreme, chochLevel: s.chochLevel,
    htfSwingTrend: s.htfSwingTrend, htfInternalTrend: s.htfInternalTrend, ltfAtr: s.ltfAtr,
    ob: s.ob, smc: s.smc,
  };
}

/** symbol:ltf -> close time of the last LTF bar already evaluated. */
const evaluatedUpTo = new Map<string, number>();

/**
 * Evaluates the LTF bars of one symbol that closed since the last
 * evaluation. A bar is used only while it is the latest closed bar of its
 * timeframe (a signal is never opened one bar late); the first evaluation
 * after a start only marks the current bar.
 */
export async function evaluateSymbol(symbol: string, now = Date.now()): Promise<{ signals: number; decisions: number }> {
  const b = book(symbol);
  let signals = 0;
  let decisions = 0;
  const fresh: SetupSignal[] = [];
  for (const combo of COMBOS) {
    const ltfSeries = b[combo.ltf];
    const last = ltfSeries[ltfSeries.length - 1];
    if (!last) continue;
    const span = INTERVAL_MS[combo.ltf];
    const closeAt = last.t + span;
    const key = `${symbol}:${combo.htf}:${combo.ltf}`;
    const done = evaluatedUpTo.get(key);
    evaluatedUpTo.set(key, closeAt);
    if (done === undefined || closeAt <= done) continue;
    if (now - closeAt > span) continue; // too late: the next bar has already closed
    const { signals: found, rejections, candidates } = evaluateSetups({
      htf: combo.htf, ltf: combo.ltf,
      htfCandles: b[combo.htf], ltfCandles: ltfSeries.slice(-LTF_WINDOW),
      options: { minObDisplacementAtr: OB_MIN_DISPLACEMENT_ATR, ...(isBtc(symbol) ? { stopExtraPct: BTC_STOP_EXTRA_PCT } : {}) },
    });
    candidateMap.set(key, candidates.map((c) => ({ ...c, symbol, htf: combo.htf, ltf: combo.ltf, updatedAt: now })));
    for (const r of rejections) {
      if (r.signalAt !== closeAt) continue;
      decisions += 1;
      await recordDecision(symbol, r.setup, r.barTime, "rejected", r.reason, r.blockId, r.details);
    }
    for (const s of found) if (s.signalAt === closeAt) fresh.push(s);
  }
  // Same move, several setups: open one per direction, the rest is confluence.
  for (const side of ["long", "short"] as const) {
    const group = fresh.filter((x) => x.side === side).sort((a, b) => priorityOf(a.setup) - priorityOf(b.setup));
    if (!group.length) continue;
    const confluence = group.map((x) => x.setup);
    decisions += group.length;
    // Highest priority first; a setup the entry filter rejects gives way to
    // the next one of the same move (e.g. a fresher 4h block).
    let main: SetupSignal | null = null;
    for (const cand of group) {
      const chochBar = chochBarMetrics(b[cand.ltf].find((c) => c.t === cand.barTime), cand.ltfAtr, cand.side);
      const res = await openSignal(symbol, cand, confluence, chochBar);
      if (res === "filtered") continue;
      if (res === "opened") signals += 1;
      main = cand;
      break;
    }
    if (main) {
      for (const dup of group.slice(group.indexOf(main) + 1)) {
        await recordDecision(symbol, dup.setup, dup.barTime, "skipped", "duplicate_same_move", dup.block.id,
          { ...signalDetails(dup), mainSetup: main.setup });
      }
    }
  }
  return { signals, decisions };
}

async function runCycle(bar: number): Promise<void> {
  const started = Date.now();
  await refreshUniverse(started);
  let failed = 0;
  let signals = 0;
  let decisions = 0;
  let lateRetries = 0;
  let error: string | null = null;
  const symbols = universe.map((s) => s.instrumentId).filter((s) => ready.has(s));
  const cycle = { bar, startedAt: started, stage: "refresh" as "refresh" | "late_retry" | "evaluate", done: 0, total: symbols.length };
  status.cycle = cycle;
  setScanBusy(true);
  // Owner 2026-11-10 (Telegram lag): a coin is evaluated as soon as its just-closed bar is in, instead of after
  // the whole universe and the late-bar retries (new signals went out 4–9 min after the bar close). Evaluations
  // run one at a time, in the order the coins arrive.
  const evaluated = new Set<string>();
  let evalChain: Promise<void> = Promise.resolve();
  const evaluate = (symbol: string) => {
    evaluated.add(symbol);
    // Owner 2026-11-13: Bitcoin has its own bot (Bitcoin Margin Master) — no BTC signals here. BTC candles are
    // still refreshed: they are the BTC context of every altcoin snapshot.
    if (isBtc(symbol)) return;
    evalChain = evalChain.then(async () => {
      try {
        const result = await evaluateSymbol(symbol);
        signals += result.signals;
        decisions += result.decisions;
      } catch (err) {
        error = err instanceof Error ? err.message : String(err);
        status.lastError = error;
        logger.error({ err, symbol }, "nihilist: evaluation failed");
      }
    });
  };
  const hasBar = (symbol: string) => {
    const s = book(symbol)["30m"];
    return s.length > 0 && s[s.length - 1].t + INTERVAL_MS["30m"] >= bar;
  };
  try {
    // Requests run in parallel up to the CoinGlass governor's limits.
    const refreshed = await Promise.all(symbols.map(async (symbol) => {
      try {
        const ok = (await refresh(symbol)) !== null;
        if (ok && hasBar(symbol)) evaluate(symbol);
        return { symbol, ok };
      } catch (err) {
        logger.warn({ err, symbol }, "nihilist: refresh failed");
        return { symbol, ok: false };
      } finally {
        cycle.done += 1;
      }
    }));
    // CoinGlass can publish the just-closed bar a little late: retry those symbols.
    for (let attempt = 0; attempt < 3; attempt++) {
      const late = refreshed.filter(({ symbol, ok }) => ok && !evaluated.has(symbol) && !hasBar(symbol));
      if (!late.length) break;
      lateRetries += late.length;
      cycle.stage = "late_retry";
      await new Promise((r) => setTimeout(r, 45_000));
      await Promise.all(late.map(async (item) => {
        try {
          item.ok = (await refresh(item.symbol)) !== null;
          if (item.ok && hasBar(item.symbol)) evaluate(item.symbol);
        } catch { item.ok = false; }
      }));
    }
    setScanBusy(false);
    cycle.stage = "evaluate";
    cycle.done = 0;
    for (const { symbol, ok } of refreshed) {
      cycle.done += 1;
      if (!ok) { failed += 1; candidateMap.forEach((_, k) => { if (k.startsWith(`${symbol}:`)) candidateMap.delete(k); }); continue; } // no data — no signal
      if (!evaluated.has(symbol)) evaluate(symbol); // still without the new bar after the retries — as before
    }
    await evalChain;
  } finally {
    setScanBusy(false);
    status.cycle = null;
    const finishedAt = Date.now();
    cycleLog.push({
      bar, startedAt: started, finishedAt, ms: finishedAt - started, checked: symbols.length, refreshFailed: failed,
      lateRetries, candidates: [...candidateMap.values()].reduce((a, c) => a + c.length, 0), signals, decisions, error,
    });
    if (cycleLog.length > CYCLE_LOG_SIZE) cycleLog = cycleLog.slice(-CYCLE_LOG_SIZE);
    await saveState("cycles", cycleLog).catch(() => undefined);
  }
  // Rejections: did they reach +10% before the stop (owner 2026-11-02). Never blocks the scan.
  void trackRejections().catch(() => undefined);
  status.lastCycleAt = Date.now();
  status.lastCycleBar = bar;
  status.lastCycleMs = Date.now() - started;
  status.lastCycleRefreshFailed = failed;
  status.lastCycleSignals = signals;
  status.lastCycleDecisions = decisions;
  status.ready = ready.size;
  await saveState("engine", status);
  logger.info({ ...status }, "nihilist: cycle done");
}

export async function startEngine(): Promise<void> {
  await waitForEngineLease();
  status.leaseAcquired = true;
  // Before the tracker starts: duplicates of an open signal are the same trade.
  await removeDuplicateSignals().catch((err) => logger.error({ err }, "nihilist: duplicate cleanup failed"));
  cycleLog = (await loadState<CycleRecord[]>("cycles").catch(() => null)) ?? [];
  status.phase = "universe";
  await refreshUniverse(Date.now());
  // Stored candles load in parallel batches; each symbol becomes ready as
  // soon as its own history is in memory. The backfill waits for this load
  // (it must see what is stored), the cycle only uses ready symbols.
  status.phase = "loading_db";
  const ids = universe.map((s) => s.instrumentId);
  const BATCH = 16;
  for (let i = 0; i < ids.length; i += BATCH) {
    const batch = ids.slice(i, i + BATCH);
    try {
      await loadFromDb(batch);
    } catch (err) {
      status.lastError = `load_from_db: ${err instanceof Error ? err.message : String(err)}`;
      logger.error({ err }, "nihilist: loading stored candles failed");
    }
    for (const symbol of batch) {
      if (!hasHistory(symbol)) continue;
      ready.add(symbol);
      await evaluateSymbol(symbol); // marks the current bars: nothing is opened late after a restart
    }
    status.loadedFromDb = Math.min(ids.length, i + BATCH);
    status.ready = ready.size;
    if (i % (BATCH * 16) === 0) logger.info({ loaded: status.loadedFromDb, ready: ready.size }, "nihilist: loading stored candles");
  }
  status.phase = "running";
  status.ready = ready.size;
  await ensureSnapshotTable().catch((err) => logSnapshotBackfillFailure(err, "nihilist: snapshot table unavailable"));
  startSnapshotBackfill();
  void backfillLoop();
  startTracker();
  startTelegram();
  startTradingRelay();
  // Owner 2026-11-05: Wyckoff + owner's volume indicators at the entry of every published signal.
  // Owner 2026-11-10: the volume study at the entry (BingX: Wyckoff, VSA colours, Elliott, ICT, liquidity) is off —
  // observation only, no effect in the final study. Stored readings stay.
  let lastBar = Math.floor(Date.now() / INTERVAL_MS["30m"]) * INTERVAL_MS["30m"];
  let lastPrune = 0;
  const tick = async () => {
    const now = Date.now();
    const bar = Math.floor((now - CYCLE_DELAY_MS) / INTERVAL_MS["30m"]) * INTERVAL_MS["30m"];
    if (bar > lastBar) {
      lastBar = bar;
      try {
        await runCycle(bar);
      } catch (err) {
        status.lastError = err instanceof Error ? err.message : String(err);
        logger.error({ err }, "nihilist: cycle failed");
      }
    }
    if (now - lastPrune > 24 * 60 * 60_000) {
      lastPrune = now;
      await pruneDb().catch((err) => logger.warn({ err }, "nihilist: prune failed"));
    }
    setTimeout(() => void tick(), 15_000);
  };
  void tick();
}
