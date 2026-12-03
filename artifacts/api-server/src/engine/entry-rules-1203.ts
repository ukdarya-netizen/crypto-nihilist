import { cgRequest } from "../market/coinglass";
import { cgBase } from "../market/derivatives";

/**
 * Owner 2026-12-03 (study of every live trade and the 60-day rerun to 03.12 on 15m candles, four market phases:
 * the late-Sep–Oct top range, the 26.10–20.11 fall, the 21–26.11 bounce, the 26.11–03.12 range):
 * no short when the crowd is heavily long on the coin — more than 75% of Binance accounts long
 * (global long/short account ratio, last closed 1h bar before the signal).
 *   Shorts under the current rules, 60 days: those with ≤25% of accounts short were the worst group in every phase —
 *   157 of 985 shorts, 25 of the 76 stop losses, +297% of +4065% profit. Without them: stops 76 → 51, max open
 *   shorts 146 → 124, max drawdown −128% → −67%; the bounce and the range phases gain, the fall phase gives up ~10%.
 *   Live shorts since 17.11 (by name): 47 such shorts — the 36 closed made −67% (8 stops); the other closed shorts +177%.
 * No data (the coin is not on Binance, CoinGlass did not answer) → the short is allowed, as the study counted it.
 * The same rule does not hold for longs (checked mirrored) — shorts only.
 */
export const SHORT_MAX_CROWD_LONG_PCT = 75;
const H = 3_600_000;

export type CrowdLong = { block: boolean; longPct: number | null; barAt: number | null };

/** Pure: blocks a short when the share of long accounts is above the threshold. */
export function shortCrowdLong(longPct: number | null, barAt: number | null = null): CrowdLong {
  const v = typeof longPct === "number" && Number.isFinite(longPct) ? longPct : null;
  return { block: v !== null && v > SHORT_MAX_CROWD_LONG_PCT, longPct: v, barAt };
}

/** Binance long-account share (%) of the last 1h bar closed by `asOf`, or null. Never throws. */
export async function binanceLongPct(symbol: string, asOf: number): Promise<{ longPct: number | null; barAt: number | null }> {
  try {
    const res = await cgRequest("/api/futures/global-long-short-account-ratio/history",
      { exchange: "Binance", symbol: `${cgBase(symbol)}USDT`, interval: "1h", limit: 6, end_time: asOf }, { health: false, priority: true });
    if (!res.ok || !Array.isArray(res.data)) return { longPct: null, barAt: null };
    const rows = (res.data as Array<Record<string, unknown>>)
      .map((r) => ({ t: Number(r.time), v: Number(r.global_account_long_percent) }))
      .filter((r) => Number.isFinite(r.t) && Number.isFinite(r.v) && r.t + H <= asOf + 60_000)
      .sort((a, b) => a.t - b.t);
    const last = rows[rows.length - 1];
    return last ? { longPct: last.v, barAt: last.t } : { longPct: null, barAt: null };
  } catch {
    return { longPct: null, barAt: null };
  }
}
