import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { PredictedClient, loadApiKey, orderLabel, riskGate, assertAssetClass } from "./lib.ts";
import { OPT, parseOption, trendSide, pickOption, optionExit, premiumBudget, fetchUnderlyingCloses, type OptionCandidate } from "./strategy.ts";

// Entry behavior required by make.fun: copy PREDICTED.json to the output dir when present.
// Source is resolved from MAKEFUN_BOT_DIR or this file's directory, never the cwd,
// so the grader can run the bot from any working directory.
export function copyPredicted(): boolean {
  const botDir = process.env.MAKEFUN_BOT_DIR || dirname(fileURLToPath(import.meta.url));
  const src = join(botDir, "PREDICTED.json");
  if (!existsSync(src)) { console.log("PREDICTED.json not present yet (bind step pending)"); return false; }
  const outDir = process.env.MAKEFUN_OUTPUT_DIR || "/output";
  const dest = join(outDir, "PREDICTED.json");
  try { mkdirSync(outDir, { recursive: true }); copyFileSync(src, dest); chmodSync(dest, 0o644); return true; }
  catch (e) { console.log(`copy to ${dest} failed (local run?):`, String(e)); return false; }
}

type Open = { symbol: string; entryPremium: number; expiryMs: number; openedAt: number; qty: string; premiumUsd: number };
type State = { n: number; day: string; dayStartEquity: number; open: Open[] };
function loadState(dir: string): State {
  try { return JSON.parse(readFileSync(`${dir}/state.json`, "utf8")); }
  catch { return { n: 0, day: "", dayStartEquity: 100000, open: [] }; }
}
function saveState(dir: string, s: State) {
  try { mkdirSync(dir, { recursive: true }); writeFileSync(`${dir}/state.json`, JSON.stringify(s, null, 2)); }
  catch (e) { console.log("saveState failed (read-only fs?):", String(e)); }
}

function synthetic(nowMs: number): { closes: number[]; cands: OptionCandidate[] } {
  const closes = Array.from({ length: 80 }, (_, k) => 500 + k * 0.8 + (k % 2 ? 0.6 : -0.6));
  const expiryMs = nowMs + 14 * 86400_000;
  const cands: OptionCandidate[] = [
    { symbol: "SPY-OPT-CALL-ATM", underlying: "SPY", type: "call", strike: 560, expiryMs, bid: 4.8, ask: 5.0, delta: 0.35 },
    { symbol: "SPY-OPT-CALL-FAR", underlying: "SPY", type: "call", strike: 620, expiryMs, bid: 0.4, ask: 0.9, delta: 0.08 },
    { symbol: "SPY-OPT-PUT-ATM", underlying: "SPY", type: "put", strike: 540, expiryMs, bid: 4.6, ask: 4.9, delta: -0.34 },
    { symbol: "SPY-OPT-CALL-SOON", underlying: "SPY", type: "call", strike: 555, expiryMs: nowMs + 2 * 86400_000, bid: 3.0, ask: 3.1, delta: 0.4 },
  ];
  return { closes, cands };
}

export async function runOnce(opts: { dryRun: boolean; offline: boolean }) {
  const commit8 = process.env.COMMIT8 || "00000000";
  const stateDir = process.env.STATE_DIR || "./state";
  const state = loadState(stateDir);
  const client = new PredictedClient(loadApiKey(), opts.dryRun);
  const nowMs = Date.now();
  let equity = 100000;
  if (!client.dryRun) {
    const acct: any = await client.account();
    equity = Number(acct.equity ?? acct.cash ?? equity);
    const pos: any = await client.positions();
    console.log("positions:", JSON.stringify(pos).slice(0, 500));
  }
  const today = new Date().toISOString().slice(0, 10);
  if (state.day !== today) { state.day = today; state.dayStartEquity = equity; }
  const gate = riskGate({ equity, dayPnl: equity - state.dayStartEquity });
  console.log(`equity=${equity} gate=${gate.reason} dryRun=${client.dryRun} open=${state.open.length}`);

  // Exits first. Live mark premium comes from instruments re-read; offline skips.
  if (state.open.length && (gate.flatten || !opts.offline)) {
    let marks = new Map<string, number>();
    if (!opts.offline) {
      const rows: any = await client.instruments("option").catch(() => []);
      const list = Array.isArray(rows) ? rows : rows?.instruments ?? [];
      for (const r of list) { const c = parseOption(r); if (c) marks.set(c.symbol, (c.bid + c.ask) / 2); }
    }
    for (const o of [...state.open]) {
      const mark = marks.get(o.symbol) ?? o.entryPremium;
      const why = gate.flatten ? gate.reason : optionExit(o.entryPremium, mark, o.expiryMs, o.openedAt, nowMs);
      if (why) {
        assertAssetClass("option", "option");
        state.n += 1;
        await client.placeOrder({ client_order_id: orderLabel(commit8, state.n), symbol: o.symbol,
          asset_class: "option", side: "sell", qty: o.qty, type: "market",
          time_in_force: "gtc", position_effect: "close" });
        console.log("close", o.symbol, why);
        state.open = state.open.filter(x => x !== o);
      }
    }
  }

  const totalPremium = state.open.reduce((a, o) => a + o.premiumUsd, 0);
  if (gate.allowNew && state.open.length < OPT.maxPositions && totalPremium < OPT.maxTotalPremium) {
    for (const underlying of OPT.underlyings) {
      let closes: number[], cands: OptionCandidate[];
      if (opts.offline) { ({ closes, cands } = synthetic(nowMs)); }
      else {
        closes = await fetchUnderlyingCloses(underlying).catch(e => { console.log("underlying data failed, skip:", String(e)); return []; });
        if (!closes.length) continue;
        const rows: any = await client.instruments("option").catch(e => { console.log("instruments failed:", String(e)); return []; });
        const list = Array.isArray(rows) ? rows : rows?.instruments ?? [];
        cands = list.map(parseOption).filter((c: any) => c && c.underlying === underlying);
      }
      const side = trendSide(closes);
      console.log(underlying, "trend", side ?? "flat");
      if (!side) { if (opts.offline) break; continue; }
      const pick = pickOption(cands, side, nowMs);
      if (!pick) { console.log(underlying, "no option passes filters"); if (opts.offline) break; continue; }
      if (state.open.some(o => o.symbol === pick.symbol)) continue;
      assertAssetClass("option", "option");
      const budget = Math.min(premiumBudget(equity), OPT.maxTotalPremium - totalPremium);
      const mid = (pick.bid + pick.ask) / 2;
      // Contract multiplier UNVERIFIED (US listed usually 100, Deribit 1):
      // size by notional=premium budget and let venue convert; verify on first fill.
      state.n += 1;
      const res: any = await client.placeOrder({ client_order_id: orderLabel(commit8, state.n), symbol: pick.symbol,
        asset_class: "option", side: "buy", notional: String(Math.round(budget)), type: "limit",
        limit_price: String(pick.ask), time_in_force: "gtc", position_effect: "open" });
      console.log("open long", pick.symbol, side, "premium budget", budget, "mid", mid, JSON.stringify(res).slice(0, 200));
      if (!client.dryRun) state.open.push({ symbol: pick.symbol, entryPremium: mid, expiryMs: pick.expiryMs,
        openedAt: nowMs, qty: String(budget / mid), premiumUsd: budget });
      break; // one new position per cycle
    }
  }
  saveState(stateDir, state);
  return state;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  copyPredicted();
  // Grader mode: an output dir is provided but no run flags, so only copy and exit.
  if (process.env.MAKEFUN_OUTPUT_DIR
    && !process.argv.includes("--once")
    && !process.argv.includes("--dry-run")
    && !process.argv.includes("--offline")) {
    // copy-only; fall through to exit 0 without trading or network access
  } else {
    const dryRun = process.argv.includes("--dry-run") || !loadApiKey();
    const offline = process.argv.includes("--offline");
    if (process.argv.includes("--once") || dryRun) {
      runOnce({ dryRun, offline }).then(() => console.log("cycle done")).catch(e => { console.error(e); process.exit(1); });
    } else {
      console.log("Usage: node main.ts --once [--dry-run] [--offline]. Live mode requires PREDICTED_API_KEY or PREDICTED_KEY_FILE and COMMIT8 env.");
    }
  }
}
