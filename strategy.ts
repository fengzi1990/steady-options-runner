import { ema } from "./lib.ts";

// Defined-risk long premium only. Naked/short options have tail losses that
// MPPM(gamma=10) punishes heavily; a long option's max loss is the premium
// paid, which we cap hard. Theta decay is the cost, so size stays tiny and
// holding period short.
export const OPT = {
  underlyings: ["SPY", "QQQ", "BTC", "ETH"],
  premiumMin: 300, premiumMax: 600,
  maxPositions: 2, maxTotalPremium: 1000,
  deltaMin: 0.25, deltaMax: 0.45,
  dteMin: 7, dteMax: 21,
  maxSpreadPct: 15,
  takePct: 40, stopPct: -35,
  maxHoldHours: 48,
  exitBeforeExpiryDays: 3,
};

export type OptionCandidate = {
  symbol: string; underlying: string; type: "call" | "put";
  strike: number; expiryMs: number; bid: number; ask: number;
  delta?: number; iv?: number;
};

// Defensive parse of GET /v1/instruments?asset_class=option rows.
// Field names are UNVERIFIED until first live read; unknown shapes are skipped.
export function parseOption(row: any): OptionCandidate | null {
  const symbol = row?.symbol ?? row?.instrument ?? row?.id;
  const underlying = String(row?.underlying ?? row?.underlying_symbol ?? "").toUpperCase();
  const rawType = String(row?.option_type ?? row?.type ?? row?.right ?? "").toLowerCase();
  const type = rawType.startsWith("c") ? "call" : rawType.startsWith("p") ? "put" : null;
  const strike = Number(row?.strike ?? row?.strike_price);
  const expiryRaw = row?.expiry ?? row?.expiration ?? row?.expiry_date ?? row?.expires_at;
  const expiryMs = typeof expiryRaw === "number" ? expiryRaw : Date.parse(String(expiryRaw ?? ""));
  const bid = Number(row?.bid ?? row?.bid_price), ask = Number(row?.ask ?? row?.ask_price);
  if (!symbol || !underlying || !type || !isFinite(strike) || !isFinite(expiryMs)) return null;
  if (!isFinite(bid) || !isFinite(ask) || bid <= 0 || ask < bid) return null;
  const delta = Number(row?.delta ?? row?.greeks?.delta);
  const iv = Number(row?.iv ?? row?.implied_volatility ?? row?.greeks?.iv);
  return { symbol: String(symbol), underlying, type, strike, expiryMs, bid, ask,
    ...(isFinite(delta) ? { delta } : {}), ...(isFinite(iv) ? { iv } : {}) };
}

export function trendSide(closes: number[]): "call" | "put" | null {
  if (closes.length < 50) return null;
  const fast = ema(closes, 10), slow = ema(closes, 30);
  const last = closes[closes.length - 1];
  if (Math.abs(fast - slow) / last < 0.002) return null;
  return fast > slow ? "call" : "put";
}

export function pickOption(cands: OptionCandidate[], side: "call" | "put", nowMs: number): OptionCandidate | null {
  const ok = cands.filter(c => {
    if (c.type !== side) return false;
    const dte = (c.expiryMs - nowMs) / 86400_000;
    if (dte < OPT.dteMin || dte > OPT.dteMax) return false;
    const mid = (c.bid + c.ask) / 2;
    if (mid <= 0 || ((c.ask - c.bid) / mid) * 100 > OPT.maxSpreadPct) return false;
    if (c.delta !== undefined && (Math.abs(c.delta) < OPT.deltaMin || Math.abs(c.delta) > OPT.deltaMax)) return false;
    return true;
  });
  ok.sort((a, b) => {
    const da = Math.abs(Math.abs(a.delta ?? 0.35) - 0.35), db = Math.abs(Math.abs(b.delta ?? 0.35) - 0.35);
    if (da !== db) return da - db;
    return (a.ask - a.bid) / a.ask - (b.ask - b.bid) / b.ask;
  });
  return ok[0] ?? null;
}

export function optionExit(entryPremium: number, markPremium: number, expiryMs: number, openedAtMs: number, nowMs: number): string | null {
  const pnlPct = ((markPremium - entryPremium) / entryPremium) * 100;
  if (pnlPct <= OPT.stopPct) return `premium stop ${pnlPct.toFixed(1)}%`;
  if (pnlPct >= OPT.takePct) return `premium take ${pnlPct.toFixed(1)}%`;
  if (nowMs - openedAtMs >= OPT.maxHoldHours * 3600_000) return "max hold 48h";
  if ((expiryMs - nowMs) / 86400_000 <= OPT.exitBeforeExpiryDays) return "expiry approaching";
  return null;
}

export function premiumBudget(equity: number): number {
  return Math.min(OPT.premiumMax, Math.max(OPT.premiumMin, equity * 0.005));
}

// Public underlying closes: Stooq daily CSV for SPY/QQQ, Hyperliquid for BTC/ETH.
// Stooq field layout UNVERIFIED until first live fetch; parse defensively.
export async function fetchUnderlyingCloses(underlying: string): Promise<number[]> {
  if (underlying === "BTC" || underlying === "ETH") {
    const end = Date.now(), start = end - 60 * 86400_000;
    const res = await fetch("https://api.hyperliquid.xyz/info", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ type: "candleSnapshot", req: { coin: underlying, interval: "1d", startTime: start, endTime: end } }),
    });
    if (!res.ok) throw new Error(`hyperliquid ${res.status}`);
    const rows: any[] = await res.json();
    return rows.map(r => +r.c).filter(isFinite);
  }
  const res = await fetch(`https://stooq.com/q/d/l/?s=${underlying.toLowerCase()}.us&i=d`);
  if (!res.ok) throw new Error(`stooq ${res.status}`);
  const text = await res.text();
  return text.trim().split("\n").slice(1).map(l => Number(l.split(",")[4])).filter(isFinite).slice(-90);
}
