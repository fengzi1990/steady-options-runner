import { test } from "node:test";
import assert from "node:assert";
import { orderLabel, bindNonce, riskGate } from "../lib.ts";
import { parseOption, trendSide, pickOption, optionExit, premiumBudget } from "../strategy.ts";

const NOW = Date.parse("2026-12-29T00:00:00Z");
const expiry = NOW + 14 * 86400_000;

test("order label and bind nonce", () => {
  assert.equal(orderLabel("ABCDEF12", 3), "mf1.abcdef12.3");
  assert.match(bindNonce("predicted-options-all-week-01", "a", "b"), /^mf1:[a-z2-7]{40}$/);
});
test("risk gate dates for options race", () => {
  assert.equal(riskGate({ equity: 100000, dayPnl: 0, now: new Date("2027-01-04T12:00:00+08:00") }).allowNew, true);
  assert.equal(riskGate({ equity: 100000, dayPnl: 0, now: new Date("2027-01-04T21:00:00+08:00") }).allowNew, false);
  assert.equal(riskGate({ equity: 100000, dayPnl: 0, now: new Date("2027-01-05T02:00:00+08:00") }).flatten, true);
  assert.equal(riskGate({ equity: 99600, dayPnl: 0, now: new Date("2026-12-29T00:00:00+08:00") }).flatten, true);
});
test("parseOption defensive", () => {
  const c = parseOption({ symbol: "SPY260116C00560000", underlying: "SPY", option_type: "call",
    strike: 560, expiry: "2027-01-12", bid: 4.8, ask: 5.0, delta: 0.35 });
  assert.equal(c?.type, "call"); assert.equal(c?.delta, 0.35);
  assert.equal(parseOption({ symbol: "X" }), null);
  assert.equal(parseOption(null), null);
});
test("trend and pick filters tail/lottery/wide/near-expiry", () => {
  const up = Array.from({ length: 80 }, (_, k) => 500 + k * 0.8 + (k % 2 ? 0.6 : -0.6));
  assert.equal(trendSide(up), "call");
  const flat = Array.from({ length: 80 }, () => 500);
  assert.equal(trendSide(flat), null);
  const cands = [
    { symbol: "GOOD", underlying: "SPY", type: "call" as const, strike: 560, expiryMs: expiry, bid: 4.8, ask: 5.0, delta: 0.35 },
    { symbol: "LOTTERY", underlying: "SPY", type: "call" as const, strike: 620, expiryMs: expiry, bid: 0.4, ask: 0.9, delta: 0.08 },
    { symbol: "SOON", underlying: "SPY", type: "call" as const, strike: 555, expiryMs: NOW + 2 * 86400_000, bid: 3, ask: 3.1, delta: 0.4 },
    { symbol: "PUT", underlying: "SPY", type: "put" as const, strike: 540, expiryMs: expiry, bid: 4.6, ask: 4.9, delta: -0.34 },
  ];
  assert.equal(pickOption(cands, "call", NOW)?.symbol, "GOOD");
  assert.equal(pickOption(cands, "put", NOW)?.symbol, "PUT");
});
test("exit and premium budget cap", () => {
  assert.ok(optionExit(5, 3, expiry, NOW, NOW + 1000)?.startsWith("premium stop"));
  assert.ok(optionExit(5, 7.5, expiry, NOW, NOW + 1000)?.startsWith("premium take"));
  assert.equal(optionExit(5, 5.2, expiry, NOW, NOW + 1000), null);
  assert.equal(premiumBudget(100000), 500);
  assert.equal(premiumBudget(1000000), 600);
});
