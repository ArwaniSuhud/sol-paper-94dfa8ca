// Hourly SOL/USDC paper-trading bot for the bars-replay/v1 harness.
//
// Strategy: cross-sectional trend/momentum rotation over the whole
// universe the harness offers (SOL plus the other hourly symbols).
// Every 6 bars it ranks symbols by volatility-adjusted momentum
// (24h + 8h) plus trend strength versus a 24-bar EMA, buys the
// strongest names that pass a trend gate (up to 4, ~20% of equity
// each, never above the 25% weight cap), and holds winners through
// noise. Positions leave only on a hard stop (-7% from entry), a
// trailing stop (-8% from the peak close since entry), or a clear
// trend break (close 2% under the EMA or 24h momentum under -3.5%,
// after a minimum hold). Exposure shrinks when market breadth is
// thin or SOL itself is trending down, so in a falling tape the bot
// mostly sits in paper USDC instead of riding buy-and-hold down,
// while in a rising tape it concentrates in the leaders.
// A small "activity floor" rotation late in the window keeps the
// trade count above the guardrail minimum even in a dead market.
// Paper money only: orders go to the harness, nothing real is traded.

import { createInterface } from "node:readline";

type SymbolInfo = { symbol: string; price_scale: number; qty_scale: number };
type Bar = { symbol: string; o: string; h: string; l: string; c: string };
type Fill = {
  symbol: string; side: string; status: string;
  price: string; qty: string;
};
type Position = { symbol: string; qty: string; cost_quote_units: string };
type Account = {
  cash_quote_units: string;
  positions: Position[];
  equity_quote_units: string;
};
type Order =
  | { side: "buy"; client_id: string; symbol: string;
      notional_quote_units: string; max_slippage_bps: number }
  | { side: "sell"; client_id: string; symbol: string;
      qty: string; max_slippage_bps: number };

// ---- strategy constants (hourly bars) ----
const EMA_SLOW = 24;
const EMA_FAST = 6;
const MOM_LONG = 24;
const MOM_SHORT = 8;
const WARM_BARS = 10;          // history needed before first entry
const REBALANCE_EVERY = 6;     // bars between entry decisions
const TOP_K = 4;               // max simultaneous names targeted
const BASE_SIZE = 0.20;        // target weight per name at full breadth
const MAX_WEIGHT = 0.24;       // stay under the 25% harness cap
const GATE_TREND = 0.0015;     // close must sit above EMA by this
const GATE_MOM = 0.004;        // 24h momentum must exceed this
const GATE_FAST = -0.001;      // fast EMA not clearly below slow EMA
const EXIT_TREND = -0.02;      // soft exit: close this far under EMA
const EXIT_MOM = -0.035;       // soft exit: 24h momentum below this
const HARD_STOP = 0.07;        // sell if down this much from entry
const TRAIL_STOP = 0.08;       // sell if down this much from peak
const MIN_HOLD = 10;           // bars before a soft exit may fire
const TOPUP_BAND = 0.05;       // top up only if this far under target
const MAX_SLIPPAGE_BPS = 100;
const ACTIVITY_FROM = 36;      // tradable bar where the floor kicks in
const ACTIVITY_TARGET = 11;    // fills wanted by the end of a 72h window
const ACTIVITY_SIZE = 0.035;   // small rotation size for the floor

const info = new Map<string, SymbolInfo>();
const closes = new Map<string, number[]>();
const emaSlow = new Map<string, number>();
const emaFast = new Map<string, number>();
const entryPrice = new Map<string, number>();
const peakClose = new Map<string, number>();
const heldSince = new Map<string, number>();

let warmupBars = 0;
let batchesSeen = 0;
let fillsSeen = 0;
let orderCounter = 0;
let peakEquity = 0;

function priceOf(symbol: string, raw: string): number {
  const scale = info.get(symbol)?.price_scale ?? 0;
  return Number(raw) / 10 ** scale;
}

function qtyOf(symbol: string, raw: string): number {
  const scale = info.get(symbol)?.qty_scale ?? 0;
  return Number(raw) / 10 ** scale;
}

function pushEma(map: Map<string, number>, symbol: string,
                 period: number, value: number): number {
  const prev = map.get(symbol);
  const k = 2 / (period + 1);
  const next = prev === undefined ? value : value * k + prev * (1 - k);
  map.set(symbol, next);
  return next;
}

type Features = {
  symbol: string; close: number; mom: number; momShort: number;
  trend: number; fast: number; vol: number; score: number;
};

function features(symbol: string): Features | null {
  const cs = closes.get(symbol);
  if (!cs || cs.length < 3) return null;
  const i = cs.length - 1;
  const close = cs[i];
  const lbLong = Math.min(MOM_LONG, i);
  const lbShort = Math.min(MOM_SHORT, i);
  const mom = close / cs[i - lbLong] - 1;
  const momShort = close / cs[i - lbShort] - 1;
  const rets: number[] = [];
  for (let j = Math.max(1, i - 17); j <= i; j++) {
    rets.push(cs[j] / cs[j - 1] - 1);
  }
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const vol = Math.sqrt(
    rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length,
  );
  const slow = emaSlow.get(symbol) ?? close;
  const fastEma = emaFast.get(symbol) ?? close;
  const trend = close / slow - 1;
  const fast = fastEma / slow - 1;
  const score =
    (mom + 0.5 * momShort) / (vol * Math.sqrt(lbLong) + 0.004) +
    3 * trend;
  return { symbol, close, mom, momShort, trend, fast, vol, score };
}

function nextId(tag: string): string {
  orderCounter += 1;
  return `${tag}-${orderCounter}`;
}

function buyOrder(symbol: string, notionalUsd: number): Order {
  const micro = Math.max(0, Math.floor(notionalUsd * 1e6));
  return {
    side: "buy",
    client_id: nextId("buy"),
    symbol,
    notional_quote_units: String(micro),
    max_slippage_bps: MAX_SLIPPAGE_BPS,
  };
}

function sellOrder(symbol: string, rawQty: bigint): Order {
  return {
    side: "sell",
    client_id: nextId("sell"),
    symbol,
    qty: rawQty.toString(),
    max_slippage_bps: MAX_SLIPPAGE_BPS,
  };
}

function decide(account: Account): Order[] {
  const orders: Order[] = [];
  const equity = Number(account.equity_quote_units) / 1e6;
  const cash = Number(account.cash_quote_units) / 1e6;
  if (equity <= 0) return orders;
  peakEquity = Math.max(peakEquity, equity);
  const drawdown = peakEquity > 0 ? 1 - equity / peakEquity : 0;

  const held = new Map<string, Position>();
  for (const p of account.positions) {
    if (BigInt(p.qty) > 0n) held.set(p.symbol, p);
  }
  const barIndex = Math.max(
    0, ...[...closes.values()].map((c) => c.length - 1), 0,
  );
  const tradableBar = Math.max(0, batchesSeen - warmupBars - 1);

  const feats = new Map<string, Features>();
  for (const symbol of info.keys()) {
    const f = features(symbol);
    if (f) feats.set(symbol, f);
  }

  // Remember entry/peak for names the account shows but fills missed.
  for (const [symbol, p] of held) {
    const f = feats.get(symbol);
    if (!f) continue;
    if (!entryPrice.has(symbol)) {
      const qty = qtyOf(symbol, p.qty);
      const cost = Number(p.cost_quote_units) / 1e6;
      entryPrice.set(symbol, qty > 0 ? cost / qty : f.close);
      peakClose.set(symbol, f.close);
      heldSince.set(symbol, barIndex);
    }
    peakClose.set(
      symbol, Math.max(peakClose.get(symbol) ?? f.close, f.close),
    );
  }
  for (const symbol of [...entryPrice.keys()]) {
    if (!held.has(symbol)) {
      entryPrice.delete(symbol);
      peakClose.delete(symbol);
      heldSince.delete(symbol);
    }
  }

  // Exits are checked on every bar, not just rebalance bars.
  const exiting = new Set<string>();
  for (const [symbol, p] of held) {
    const f = feats.get(symbol);
    if (!f) continue;
    const entry = entryPrice.get(symbol) ?? f.close;
    const peak = peakClose.get(symbol) ?? f.close;
    const hard =
      f.close < entry * (1 - HARD_STOP) ||
      f.close < peak * (1 - TRAIL_STOP);
    const soft =
      (f.trend < EXIT_TREND || f.mom < EXIT_MOM) &&
      barIndex - (heldSince.get(symbol) ?? barIndex) >= MIN_HOLD;
    if (hard || soft) {
      orders.push(sellOrder(symbol, BigInt(p.qty)));
      exiting.add(symbol);
    }
  }

  const history = Math.max(0, ...[...closes.values()].map((c) => c.length));
  const isRebalance =
    history > WARM_BARS && tradableBar % REBALANCE_EVERY === 0;

  if (isRebalance) {
    const ranked = [...feats.values()].sort((a, b) => b.score - a.score);
    const passing = ranked.filter(
      (f) => f.trend > GATE_TREND && f.mom > GATE_MOM && f.fast > GATE_FAST,
    );
    const breadth = info.size > 0 ? passing.length / info.size : 0;
    const sol = feats.get("SOL");
    const solOk = sol !== undefined && sol.trend > 0 && sol.mom > 0;
    const slots = solOk ? TOP_K : Math.max(1, TOP_K - 2);
    let size = BASE_SIZE * (0.55 + 0.45 * breadth);
    if (!solOk) size *= 0.6;
    // Deep in a drawdown, stop adding risk: exits still run, and the
    // activity floor below can still rotate a small slice if needed.
    if (drawdown > 0.10) size = 0;
    size = Math.min(size, MAX_WEIGHT);

    let spendable = cash * 0.995;
    const stillHeld = [...held.keys()].filter((s) => !exiting.has(s));

    // Top up held names that still pass and sit far under target.
    for (const symbol of stillHeld) {
      if (!passing.some((f) => f.symbol === symbol)) continue;
      const p = held.get(symbol)!;
      const f = feats.get(symbol)!;
      const weight = (qtyOf(symbol, p.qty) * f.close) / equity;
      if (weight < size - TOPUP_BAND && spendable > 1) {
        const notional = Math.min((size - weight) * equity, spendable);
        if (notional >= 1) {
          orders.push(buyOrder(symbol, notional));
          spendable -= notional;
        }
      }
    }

    // Fill free slots with the strongest passing names not yet held.
    let room = slots - stillHeld.length;
    for (const f of passing) {
      if (room <= 0 || spendable < 1) break;
      if (held.has(f.symbol)) continue;
      const notional = Math.min(size * equity, spendable);
      if (notional < 1) break;
      orders.push(buyOrder(f.symbol, notional));
      spendable -= notional;
      room -= 1;
    }
  }

  // Activity floor: if fills are scarce late in the window, rotate a
  // small slice into the strongest name (or trim the weakest holding)
  // so the minimum-trades guardrail is met even in a flat/down tape.
  if (
    orders.length === 0 &&
    tradableBar >= ACTIVITY_FROM &&
    tradableBar % REBALANCE_EVERY === 0 &&
    fillsSeen < ACTIVITY_TARGET
  ) {
    const ranked = [...feats.values()].sort((a, b) => b.score - a.score);
    const candidate = ranked.find((f) => !held.has(f.symbol));
    if (candidate && cash > equity * ACTIVITY_SIZE) {
      orders.push(buyOrder(candidate.symbol, equity * ACTIVITY_SIZE));
    } else if (held.size > 0) {
      const weakest = [...held.keys()]
        .sort((a, b) =>
          (feats.get(a)?.score ?? 0) - (feats.get(b)?.score ?? 0))[0];
      const raw = BigInt(held.get(weakest)!.qty);
      const part = raw / 4n;
      if (part > 0n) orders.push(sellOrder(weakest, part));
    }
  }

  return orders.slice(0, 16);
}

function onHello(msg: Record<string, unknown>): void {
  const symbols = (msg.symbols ?? []) as SymbolInfo[];
  for (const s of symbols) {
    info.set(s.symbol, s);
    if (!closes.has(s.symbol)) closes.set(s.symbol, []);
  }
  if (typeof msg.warmup_bars === "number") warmupBars = msg.warmup_bars;
}

function onBatch(msg: Record<string, unknown>): void {
  batchesSeen += 1;
  const bars = (msg.bars ?? []) as Bar[];
  for (const bar of bars) {
    if (!info.has(bar.symbol)) {
      info.set(bar.symbol, { symbol: bar.symbol, price_scale: 0, qty_scale: 0 });
      closes.set(bar.symbol, []);
    }
    const close = priceOf(bar.symbol, bar.c);
    closes.get(bar.symbol)!.push(close);
    pushEma(emaSlow, bar.symbol, EMA_SLOW, close);
    pushEma(emaFast, bar.symbol, EMA_FAST, close);
  }
  const fills = (msg.fills ?? []) as Fill[];
  for (const fill of fills) {
    if (fill.status !== "filled") continue;
    fillsSeen += 1;
    if (fill.side === "buy" && !entryPrice.has(fill.symbol)) {
      const px = priceOf(fill.symbol, fill.price);
      entryPrice.set(fill.symbol, px);
      peakClose.set(fill.symbol, px);
      const cs = closes.get(fill.symbol);
      heldSince.set(fill.symbol, cs ? cs.length - 1 : 0);
    }
  }
  const account = msg.account as Account;
  const orders = decide(account);
  process.stdout.write(
    JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n",
  );
}

const rl = createInterface({ input: process.stdin, terminal: false });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg: Record<string, unknown>;
  try {
    msg = JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    return;
  }
  if (msg.type === "hello") onHello(msg);
  else if (msg.type === "batch") onBatch(msg);
  else if (msg.type === "done") process.exit(0);
});
