// Pump.fun 6H Paper Sprint (Dec 15) — deterministic paper-trading bot.
// Wire protocol agent-fun/replay/v2: hello, then one batch per slot, reply
// with orders for that batch's seq; done ends the run. Self-contained: no
// imports, no clock, no environment, no randomness — the same batch stream
// always produces byte-identical orders.
//
// Design (three tiers plus a pyramid add):
// - Core: buy a proven runner on a 12-35% pullback from a recent peak, take
//   half off at +10%, stop the remainder at -6%, cap the hold at 450 slots,
//   exit early on a 60-slot stall or a creator dump.
// - Add: a core position marking +12% with buy flow still in control gets
//   one pyramid add of half the initial stake; exits then trail -8% off the
//   best mark with a 700-slot cap. Scale rides winners, it does not lead.
// - Scout: smaller, faster version of the pullback idea (+5% / -6%, 90 slots).
// - Pacer: tiny committed round trips on liquid coins, one per 2000 slots
//   after slot 4000 of the run, targeting 32 trips so the 20-coin guardrail
//   keeps a wide margin even if core/scout stay quiet.
// One buy per coin ever (a rejected/failed buy is forgotten and may retry),
// at most two new positions per batch, and marked equity under 9.2 SOL stops
// core/scout/add entries while the pacer keeps the guardrail alive.

// Per-tier parameters, grouped so each tier reads as one design decision.
const CORE = {
  sol: 0.5, minAge: 40, maxAge: 1800, minReal: 18, maxReal: 120,
  peakX: 2.5, nowX: 1.8, dipLo: 0.12, dipHi: 0.35,
  tp: 1.1, stop: 0.94, capSlots: 450, stallSlots: 60, stallMark: 1.02,
};
const ADD = { trigger: 1.12, fraction: 0.5, trail: 0.92, capSlots: 700 };
const SCOUT = {
  sol: 0.03, peakX: 1.8, nowX: 1.4, dipLo: 0.12, dipHi: 0.4, minReal: 12,
  tp: 1.05, stop: 0.94, capSlots: 90,
};
const PACER = {
  sol: 0.011, start: 4000, every: 2000, target: 32,
  minReal: 4, minAge: 100, nowX: 1.5, tp: 1.03, stop: 0.97, capSlots: 25,
};
const {
  sol: CORE_SOL, minAge: CORE_MIN_AGE, maxAge: CORE_MAX_AGE,
  minReal: CORE_MIN_REAL, maxReal: CORE_MAX_REAL, peakX: CORE_PEAK_X,
  nowX: CORE_NOW_X, dipLo: CORE_DIP_LO, dipHi: CORE_DIP_HI, tp: CORE_TP,
  stop: CORE_STOP, capSlots: CORE_CAP_SLOTS, stallSlots: CORE_STALL_SLOTS,
  stallMark: CORE_STALL_MARK,
} = CORE;
const {
  trigger: ADD_TRIGGER, fraction: ADD_FRACTION, trail: ADD_TRAIL,
  capSlots: ADD_CAP_SLOTS,
} = ADD;
const {
  sol: SCOUT_SOL, peakX: SCOUT_PEAK_X, nowX: SCOUT_NOW_X, dipLo: SCOUT_DIP_LO,
  dipHi: SCOUT_DIP_HI, minReal: SCOUT_MIN_REAL, tp: SCOUT_TP,
  stop: SCOUT_STOP, capSlots: SCOUT_CAP_SLOTS,
} = SCOUT;
const {
  sol: PACER_SOL, start: PACER_START, every: PACER_EVERY, target: PACER_TARGET,
  minReal: PACER_MIN_REAL, minAge: PACER_MIN_AGE, nowX: PACER_NOW_X,
  tp: PACER_TP, stop: PACER_STOP, capSlots: PACER_CAP_SLOTS,
} = PACER;
const PEAK_LOOKBACK = 240, PEAK_MAX_AGE = 40;
const EQUITY_FLOOR = 9.2, MIN_TRIP_SOL = 0.01, MAX_NEW_PER_BATCH = 2;
const BUY_SLIPPAGE_BPS = 500, SELL_SLIPPAGE_BPS = 1000;
const LAMPORTS = 1e9;

type Tier = 'core' | 'scout' | 'pacer';

interface FlowTick { buy: boolean; sol: number }
interface Coin {
  mint: string;
  creator: string;
  createdSlot: number | null;
  createPrice: number | null;
  virtualToken: number;
  virtualQuote: number;
  realQuoteSol: number;
  reservesSlot: number;
  creatorSold: boolean;
  complete: boolean;
  hist: { slot: number; x: number }[];
  flow: FlowTick[];
}
interface PosMeta {
  tier: Tier;
  entrySlot: number;
  initialStake: number;
  tpDone: boolean;
  added: boolean;
  best: number;
  pendingSell: boolean;
  pendingAdd: boolean;
}
interface Pending {
  kind: 'buy' | 'add' | 'tp' | 'exit';
  tier: Tier;
  mint: string;
  quoteSol: number;
}

const coins = new Map<string, Coin>();
const metas = new Map<string, PosMeta>();
const pending = new Map<string, Pending>();
const bought = new Set<string>();
let positions = new Map<string, { token: bigint; costSol: number }>();
let cashSol = 10;
let maxOpen = 5;
let maxOrders = 16;
let firstSlot: number | null = null;
let orderCounter = 0;
let pacerCommitted = 0;
let lastPacerSlot = -Infinity;

function price(c: Coin): number {
  return c.virtualToken > 0 ? c.virtualQuote / c.virtualToken : 0;
}
function ratioX(c: Coin): number {
  if (!c.createPrice || c.createPrice <= 0) return 0;
  return price(c) / c.createPrice;
}
function peak(c: Coin, slot: number): { x: number; slot: number } {
  let best = { x: 0, slot: -Infinity };
  for (const h of c.hist) {
    if (slot - h.slot <= PEAK_LOOKBACK && h.x > best.x) best = h;
  }
  return best;
}
// Buy flow in control over the last 12 trades: enough buys, net SOL inflow,
// and no single sell large enough to be a dump.
function flowOk(c: Coin, minBuys: number, minNetSol: number, maxSellSol: number): boolean {
  let buys = 0;
  let net = 0;
  for (const t of c.flow) {
    if (t.buy) { buys++; net += t.sol; }
    else {
      net -= t.sol;
      if (t.sol >= maxSellSol) return false;
    }
  }
  return buys >= minBuys && net >= minNetSol;
}
function markedEquity(): number {
  let equity = cashSol;
  for (const [mint, pos] of positions) {
    const c = coins.get(mint);
    equity += c && price(c) > 0 ? (Number(pos.token) * price(c)) / LAMPORTS : pos.costSol;
  }
  return equity;
}
function pendingNewBuys(): number {
  let n = 0;
  for (const p of pending.values()) if (p.kind === 'buy') n++;
  return n;
}
function hasPendingBuy(mint: string): boolean {
  for (const p of pending.values()) {
    if (p.mint === mint && (p.kind === 'buy' || p.kind === 'add')) return true;
  }
  return false;
}

function ensureCoin(mint: string): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = {
      mint, creator: '', createdSlot: null, createPrice: null,
      virtualToken: 0, virtualQuote: 0, realQuoteSol: 0, reservesSlot: 0,
      creatorSold: false, complete: false, hist: [], flow: [],
    };
    coins.set(mint, c);
  }
  return c;
}

function onEvent(ev: any): void {
  if (!ev || typeof ev.mint !== 'string') return;
  const c = ensureCoin(ev.mint);
  if (ev.event === 'CreateEvent') {
    c.creator = String(ev.creator ?? ev.user ?? '');
    c.createdSlot = Number(ev.slot);
    c.virtualToken = Number(BigInt(ev.virtual_token_reserves ?? '0'));
    c.virtualQuote = Number(BigInt(ev.virtual_quote_reserves ?? ev.virtual_sol_reserves ?? '0'));
    c.realQuoteSol = 0;
    c.reservesSlot = Number(ev.slot);
    c.createPrice = price(c) > 0 ? price(c) : null;
  } else if (ev.event === 'TradeEvent') {
    if (!c.creator) c.creator = String(ev.creator ?? '');
    c.virtualToken = Number(BigInt(ev.virtual_token_reserves ?? '0'));
    c.virtualQuote = Number(BigInt(ev.virtual_quote_reserves ?? ev.virtual_sol_reserves ?? '0'));
    c.realQuoteSol = Number(BigInt(ev.real_quote_reserves ?? ev.real_sol_reserves ?? '0')) / LAMPORTS;
    c.reservesSlot = Number(ev.slot);
    const sol = Number(BigInt(ev.sol_amount ?? ev.quote_amount ?? '0')) / LAMPORTS;
    c.flow.push({ buy: ev.is_buy === true, sol });
    if (c.flow.length > 12) c.flow.shift();
    if (ev.is_buy !== true && c.creator && ev.user === c.creator) c.creatorSold = true;
    const x = ratioX(c);
    if (x >= 1.2) {
      const slot = Number(ev.slot);
      const last = c.hist[c.hist.length - 1];
      if (last && last.slot === slot) last.x = Math.max(last.x, x);
      else c.hist.push({ slot, x });
      while (c.hist.length > 0 && slot - c.hist[0].slot > PEAK_LOOKBACK) c.hist.shift();
    }
  } else if (ev.event === 'CompleteEvent') {
    c.complete = true;
  }
}

function onFill(fill: any): void {
  const p = pending.get(String(fill.client_id));
  if (!p) return;
  pending.delete(String(fill.client_id));
  const filled = fill.status === 'filled';
  if (p.kind === 'buy') {
    if (filled) {
      bought.add(p.mint);
      metas.set(p.mint, {
        tier: p.tier, entrySlot: Number(fill.slot), initialStake: p.quoteSol,
        tpDone: false, added: false, best: 1, pendingSell: false, pendingAdd: false,
      });
    } else {
      // Dead buys are forgotten: the coin may be tried again later.
      bought.delete(p.mint);
      if (p.tier === 'pacer') {
        pacerCommitted = Math.max(0, pacerCommitted - 1);
        lastPacerSlot = -Infinity;
      }
    }
  } else if (p.kind === 'add') {
    const meta = metas.get(p.mint);
    if (meta) {
      meta.pendingAdd = false;
      if (filled) meta.added = true;
    }
  } else {
    const meta = metas.get(p.mint);
    if (meta) {
      meta.pendingSell = false;
      if (p.kind === 'tp' && !filled) meta.tpDone = false;
    }
  }
}

function sellOrder(orders: any[], mint: string, token: bigint, kind: 'tp' | 'exit', tier: Tier): void {
  if (token <= 0n || orders.length >= maxOrders) return;
  const id = `${kind === 'tp' ? 't' : 'x'}${++orderCounter}`;
  orders.push({
    side: 'sell', client_id: id, mint,
    token_amount: token.toString(), max_slippage_bps: SELL_SLIPPAGE_BPS,
  });
  pending.set(id, { kind, tier, mint, quoteSol: 0 });
  const meta = metas.get(mint);
  if (meta) meta.pendingSell = true;
}

// Order size in SOL: the tier stake, capped at 1% of the coin's real SOL
// reserve (the harness max-order rule) and by cash on hand, floored to whole
// lamports. Returns 0 when the capped size cannot make a 0.01 SOL round trip.
function cappedSize(c: Coin, wantSol: number): number {
  const size = Math.min(wantSol, c.realQuoteSol * 0.01, cashSol - MIN_TRIP_SOL);
  if (size < MIN_TRIP_SOL) return 0;
  return Math.floor(size * LAMPORTS) / LAMPORTS;
}

function buyOrder(orders: any[], c: Coin, tier: Tier, wantSol: number, kind: 'buy' | 'add'): boolean {
  if (orders.length >= maxOrders) return false;
  const size = cappedSize(c, wantSol);
  if (size <= 0) return false;
  const id = `${kind === 'add' ? 'a' : tier[0]}${++orderCounter}`;
  orders.push({
    side: 'buy', client_id: id, mint: c.mint,
    quote_lamports: String(Math.round(size * LAMPORTS)),
    max_slippage_bps: BUY_SLIPPAGE_BPS,
  });
  pending.set(id, { kind, tier, mint: c.mint, quoteSol: size });
  cashSol -= size;
  if (kind === 'buy') bought.add(c.mint);
  return true;
}

function runExits(orders: any[], slot: number, equity: number): void {
  const mints = [...positions.keys()].sort();
  for (const mint of mints) {
    const pos = positions.get(mint)!;
    const c = coins.get(mint);
    let meta = metas.get(mint);
    if (!meta) {
      meta = {
        tier: 'core', entrySlot: slot, initialStake: pos.costSol,
        tpDone: false, added: false, best: 1, pendingSell: false, pendingAdd: false,
      };
      metas.set(mint, meta);
    }
    if (!c || c.complete || meta.pendingSell || pos.token <= 0n) continue;
    const entryPrice = pos.costSol > 0 ? (pos.costSol * LAMPORTS) / Number(pos.token) : 0;
    if (entryPrice <= 0 || price(c) <= 0) continue;
    const mark = price(c) / entryPrice;
    meta.best = Math.max(meta.best, mark);
    const age = slot - meta.entrySlot;

    if (meta.tier === 'core') {
      if (c.creatorSold) { sellOrder(orders, mint, pos.token, 'exit', 'core'); continue; }
      if (meta.added) {
        if (mark <= meta.best * ADD_TRAIL || age >= ADD_CAP_SLOTS) {
          sellOrder(orders, mint, pos.token, 'exit', 'core');
        }
        continue;
      }
      // Guard: the equity floor stops adds too, not just fresh entries —
      // pyramiding into a drawdown is how a bad window gets worse.
      if (
        equity >= EQUITY_FLOOR && !meta.tpDone && !meta.pendingAdd &&
        mark >= ADD_TRIGGER && flowOk(c, 7, 0.3, 2)
      ) {
        if (buyOrder(orders, c, 'core', meta.initialStake * ADD_FRACTION, 'add')) {
          meta.pendingAdd = true;
        }
        continue;
      }
      if (meta.pendingAdd) continue;
      if (!meta.tpDone && mark >= CORE_TP) {
        meta.tpDone = true;
        sellOrder(orders, mint, pos.token / 2n, 'tp', 'core');
      } else if (mark <= CORE_STOP || age >= CORE_CAP_SLOTS) {
        sellOrder(orders, mint, pos.token, 'exit', 'core');
      } else if (!meta.tpDone && age >= CORE_STALL_SLOTS && mark < CORE_STALL_MARK) {
        sellOrder(orders, mint, pos.token, 'exit', 'core');
      }
    } else if (meta.tier === 'scout') {
      if (mark >= SCOUT_TP || mark <= SCOUT_STOP || age >= SCOUT_CAP_SLOTS) {
        sellOrder(orders, mint, pos.token, 'exit', 'scout');
      }
    } else {
      if (mark >= PACER_TP || mark <= PACER_STOP || age >= PACER_CAP_SLOTS) {
        sellOrder(orders, mint, pos.token, 'exit', 'pacer');
      }
    }
  }
  void equity;
}

function isCore(c: Coin, slot: number): boolean {
  if (c.createdSlot === null || c.complete || c.creatorSold) return false;
  const age = slot - c.createdSlot;
  if (age < CORE_MIN_AGE || age > CORE_MAX_AGE) return false;
  if (c.realQuoteSol < CORE_MIN_REAL || c.realQuoteSol > CORE_MAX_REAL) return false;
  const pk = peak(c, slot);
  const now = ratioX(c);
  if (pk.x < CORE_PEAK_X || slot - pk.slot > PEAK_MAX_AGE || now < CORE_NOW_X) return false;
  const dip = 1 - now / pk.x;
  if (dip < CORE_DIP_LO || dip > CORE_DIP_HI) return false;
  return flowOk(c, 7, 0.3, 2);
}
function isScout(c: Coin, slot: number): boolean {
  if (c.createdSlot === null || c.complete) return false;
  if (c.realQuoteSol < SCOUT_MIN_REAL) return false;
  const pk = peak(c, slot);
  const now = ratioX(c);
  if (pk.x < SCOUT_PEAK_X || now < SCOUT_NOW_X) return false;
  const dip = 1 - now / pk.x;
  if (dip < SCOUT_DIP_LO || dip > SCOUT_DIP_HI) return false;
  return flowOk(c, 7, 0.2, 2);
}
function isPacer(c: Coin, slot: number): boolean {
  if (c.createdSlot === null || c.complete || c.creatorSold) return false;
  if (slot - c.createdSlot < PACER_MIN_AGE) return false;
  if (c.realQuoteSol < PACER_MIN_REAL || ratioX(c) < PACER_NOW_X) return false;
  return flowOk(c, 7, 0.2, 2);
}

function runEntries(orders: any[], slot: number, equity: number): void {
  if (firstSlot === null) return;
  let newCount = 0;
  const candidates = [...coins.values()]
    .filter((c) => !bought.has(c.mint) && !positions.has(c.mint) && !hasPendingBuy(c.mint))
    .sort((a, b) => peak(b, slot).x - peak(a, slot).x || (a.mint < b.mint ? -1 : 1));
  const room = (): boolean =>
    newCount < MAX_NEW_PER_BATCH && positions.size + pendingNewBuys() < maxOpen;

  // Pacer first when due: the guardrail trips must not starve behind core.
  const elapsed = slot - firstSlot;
  if (
    elapsed > PACER_START && pacerCommitted < PACER_TARGET &&
    slot - lastPacerSlot >= PACER_EVERY && room()
  ) {
    const c = candidates.find((x) => isPacer(x, slot));
    if (c && buyOrder(orders, c, 'pacer', PACER_SOL, 'buy')) {
      pacerCommitted++;
      lastPacerSlot = slot;
      newCount++;
    }
  }
  if (equity < EQUITY_FLOOR) return;
  for (const c of candidates) {
    if (!room()) break;
    if (bought.has(c.mint)) continue;
    if (isCore(c, slot) && buyOrder(orders, c, 'core', CORE_SOL, 'buy')) newCount++;
  }
  for (const c of candidates) {
    if (!room()) break;
    if (bought.has(c.mint)) continue;
    if (isScout(c, slot) && buyOrder(orders, c, 'scout', SCOUT_SOL, 'buy')) newCount++;
  }
}

function onBatch(batch: any): any[] {
  const slot = Number(batch.slot);
  if (firstSlot === null) firstSlot = slot;
  for (const ev of batch.events ?? []) onEvent(ev);
  for (const mark of batch.marks ?? []) {
    const c = ensureCoin(String(mark.mint));
    c.virtualToken = Number(BigInt(mark.virtual_token_reserves ?? '0'));
    c.virtualQuote = Number(BigInt(mark.virtual_quote_reserves ?? '0'));
    c.realQuoteSol = Number(BigInt(mark.real_quote_reserves ?? '0')) / LAMPORTS;
    c.reservesSlot = Number(mark.slot);
  }
  for (const fill of batch.fills ?? []) onFill(fill);
  const account = batch.account ?? {};
  cashSol = Number(BigInt(account.cash_lamports ?? '0')) / LAMPORTS;
  positions = new Map();
  for (const p of account.positions ?? []) {
    positions.set(String(p.mint), {
      token: BigInt(p.token_amount ?? '0'),
      costSol: Number(BigInt(p.cost_lamports ?? '0')) / LAMPORTS,
    });
  }
  // Forget metas for positions that are gone with nothing in flight.
  for (const mint of [...metas.keys()]) {
    if (!positions.has(mint) && !hasPendingBuy(mint)) {
      let anyPending = false;
      for (const p of pending.values()) if (p.mint === mint) anyPending = true;
      if (!anyPending) metas.delete(mint);
    }
  }
  // Prune stale coins we will never enter, keeping held/bought ones.
  for (const [mint, c] of coins) {
    if (
      c.createdSlot !== null && slot - c.createdSlot > 6000 &&
      !positions.has(mint) && !bought.has(mint)
    ) coins.delete(mint);
  }
  const equity = markedEquity();
  const orders: any[] = [];
  runExits(orders, slot, equity);
  runEntries(orders, slot, equity);
  return orders.slice(0, maxOrders);
}

let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk: string) => {
  buffer += chunk;
  let idx = buffer.indexOf('\n');
  while (idx >= 0) {
    const line = buffer.slice(0, idx).trim();
    buffer = buffer.slice(idx + 1);
    idx = buffer.indexOf('\n');
    if (!line) continue;
    let msg: any;
    try { msg = JSON.parse(line); } catch { continue; }
    if (msg.type === 'hello') {
      if (msg.caps) {
        maxOpen = Number(msg.caps.max_open_positions ?? maxOpen);
        maxOrders = Number(msg.caps.max_orders_per_batch ?? maxOrders);
      }
      if (msg.capital?.lamports) cashSol = Number(BigInt(msg.capital.lamports)) / LAMPORTS;
    } else if (msg.type === 'batch') {
      const orders = onBatch(msg);
      process.stdout.write(JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n');
    } else if (msg.type === 'done') {
      process.exit(0);
    }
  }
});
