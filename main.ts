// Pump.fun 6H paper sprint bot (agent-fun/replay/v2, self-contained wire protocol).
//
// Design: proven-runner pullback scalp, three tiers, sized for a fresh 6h final
// (~54k slots) with a hard guardrail floor of >=20 round trips >=0.01 SOL.
//
//  core   0.50 SOL (capped at 1% of real reserve): a coin that already ran
//         >=2.5x from create, pulled back 12-35% off a recent peak, still
//         >=1.8x, buy flow in control, creator has not sold. Half out at
//         +10%, remainder to -6% stop / 450-slot cap / creator dump, with a
//         60-slot stall exit below +2% before take-profit.
//  add    SCALE (the paid band runs ~200 fills with pyramid adds; initial
//         stake increases measured worse, so scale rides winners instead):
//         a core position marking >=+12% with buy flow still in control gets
//         ONE add of 50% of the initial stake (1%-of-reserve capped). After
//         an add, the exit switches to a trailing stop: -8% off the best
//         mark since entry, hard cap extended to 700 slots.
//  scout  0.03 SOL on looser runner/pullback shape, +5% / -6%, 90-slot cap.
//  pacer  0.011 SOL guardrail insurance: pace one committed trip per 2000
//         slots after slot 4000 of the run, target cap 32 (>=30 projected
//         margin over the 20-coin floor), quick flips on liquid coins.
//
// Deterministic: no clock, no environment, no randomness. One entry per coin
// per tier-shape ever (dead buys are forgotten and may retry); at most 2 new
// positions per batch; marked equity under 9.2 SOL stops core/scout/add
// while the pacer keeps the guardrail alive.

const SOL = 1_000_000_000n;
const MAX_OPEN = 5;
const MAX_ORDERS = 16;
const BUY_SLIP_BPS = 800;
const SELL_SLIP_BPS = 1500;

const CORE_STAKE = SOL / 2n; // 0.50 SOL
const ADD_FRACTION_NUM = 1n; // add = 1/2 of initial core stake
const ADD_FRACTION_DEN = 2n;
const ADD_TRIGGER = 1.12; // mark/cost at which a winner gets its add
const TRAIL_STOP = 0.92; // exit if mark falls to 92% of best mark post-add
const SCOUT_STAKE = 30_000_000n; // 0.03 SOL
const PACER_STAKE = 11_000_000n; // 0.011 SOL
const MIN_TRIP = 10_000_000n; // guardrail round-trip floor 0.01 SOL
const EQUITY_FLOOR = 9_200_000_000n; // 9.2 SOL marked equity

type Tier = 'core' | 'scout' | 'pacer';

interface Trade { slot: number; buy: boolean; sol: number; user: string }
interface Coin {
  mint: string;
  createdSlot: number | null;
  creator: string;
  creatorSold: boolean;
  createPrice: number; // virtual quote per virtual token at create
  price: number; // latest virtual quote per virtual token
  realSol: number; // latest real quote reserve, SOL
  complete: boolean;
  hist: { slot: number; ratio: number }[]; // price/createPrice samples
  trades: Trade[]; // last trades, newest last
}
interface Pos {
  tier: Tier;
  entrySlot: number;
  initialStake: bigint;
  added: boolean;
  tpDone: boolean;
  bestMark: number; // best mark/cost ratio seen
}
interface Pending { mint: string; side: 'buy' | 'sell'; tier: Tier; stake: bigint }

const coins = new Map<string, Coin>();
const positions = new Map<string, Pos>(); // our meta for held mints
const held = new Map<string, { tokens: bigint; cost: bigint }>(); // account truth
const pending = new Map<string, Pending>();
const everBought = new Set<string>(); // mints with a filled buy (any tier)
const committedTrips = new Set<string>(); // mints with filled buy >= MIN_TRIP
let cash = 10n * SOL;
let firstSlot: number | null = null;
let orderSeq = 0;

function priceOf(vq: string, vt: string): number {
  const t = Number(BigInt(vt));
  return t > 0 ? Number(BigInt(vq)) / t : 0;
}

function getCoin(mint: string): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = {
      mint, createdSlot: null, creator: '', creatorSold: false,
      createPrice: 0, price: 0, realSol: 0, complete: false, hist: [], trades: [],
    };
    coins.set(mint, c);
  }
  return c;
}

function ratio(c: Coin): number {
  return c.createPrice > 0 && c.price > 0 ? c.price / c.createPrice : 0;
}

// Recent peak: max ratio in the last 240 slots and how old that peak is.
function recentPeak(c: Coin, slot: number): { peak: number; age: number } {
  let peak = 0; let peakSlot = -1;
  for (const h of c.hist) {
    if (slot - h.slot > 240) continue;
    if (h.ratio > peak) { peak = h.ratio; peakSlot = h.slot; }
  }
  return { peak, age: peakSlot < 0 ? 9999 : slot - peakSlot };
}

// Last-12-trades flow: buy count, net SOL, biggest single sell.
function flow(c: Coin): { buys: number; net: number; maxSell: number } {
  const last = c.trades.slice(-12);
  let buys = 0; let net = 0; let maxSell = 0;
  for (const t of last) {
    if (t.buy) { buys++; net += t.sol; } else { net -= t.sol; if (t.sol > maxSell) maxSell = t.sol; }
  }
  return { buys, net, maxSell };
}

function flowInControl(c: Coin, minNet: number): boolean {
  const f = flow(c);
  return f.buys >= 7 && f.net >= minNet && f.maxSell < 2;
}

function pullback(c: Coin, slot: number): { peak: number; dip: number; peakAge: number } {
  const { peak, age } = recentPeak(c, slot);
  const now = ratio(c);
  return { peak, dip: peak > 0 ? 1 - now / peak : 0, peakAge: age };
}

function tradable(c: Coin): boolean {
  return !c.complete && c.price > 0 && !c.creatorSold;
}

function coreSignal(c: Coin, slot: number): boolean {
  if (!tradable(c) || c.createdSlot === null) return false;
  const age = slot - c.createdSlot;
  if (age < 40 || age > 1800) return false;
  if (c.realSol < 18 || c.realSol > 120) return false;
  const { peak, dip, peakAge } = pullback(c, slot);
  if (peak < 2.5 || peakAge > 40) return false;
  if (ratio(c) < 1.8) return false;
  if (dip < 0.12 || dip > 0.35) return false;
  return flowInControl(c, 0.3);
}

function scoutSignal(c: Coin, slot: number): boolean {
  if (!tradable(c) || c.createdSlot === null) return false;
  const age = slot - c.createdSlot;
  if (age < 30 || age > 1800) return false;
  if (c.realSol < 12) return false;
  const { peak, dip, peakAge } = pullback(c, slot);
  if (peak < 1.8 || peakAge > 60) return false;
  if (ratio(c) < 1.4) return false;
  if (dip < 0.12 || dip > 0.40) return false;
  return flowInControl(c, 0.2);
}

function pacerSignal(c: Coin, slot: number): boolean {
  if (!tradable(c) || c.createdSlot === null) return false;
  if (slot - c.createdSlot < 100) return false;
  if (c.realSol < 4) return false;
  if (ratio(c) < 1.5) return false;
  return flowInControl(c, 0.1);
}

// 1% of real reserve is the harness size cap per mint per reply.
function sizeCap(c: Coin): bigint {
  return BigInt(Math.floor(c.realSol * 1e9)) / 100n;
}

function markRatio(mint: string): number {
  const h = held.get(mint);
  const c = coins.get(mint);
  if (!h || !c || h.cost === 0n || c.price <= 0) return 0;
  return (Number(h.tokens) * c.price) / Number(h.cost);
}

function markedEquity(): bigint {
  let eq = cash;
  for (const [mint, h] of held) {
    const c = coins.get(mint);
    if (c && c.price > 0) eq += BigInt(Math.floor(Number(h.tokens) * c.price));
    else eq += h.cost;
  }
  return eq;
}

function pendingBuyMints(): Set<string> {
  const s = new Set<string>();
  for (const p of pending.values()) if (p.side === 'buy') s.add(p.mint);
  return s;
}
function hasPending(mint: string, side: 'buy' | 'sell'): boolean {
  for (const p of pending.values()) if (p.mint === mint && p.side === side) return true;
  return false;
}

interface Order { side: 'buy' | 'sell'; client_id: string; mint: string; quote_lamports?: string; token_amount?: string; max_slippage_bps: number }

function decide(slot: number, touched: string[]): Order[] {
  const orders: Order[] = [];
  const send = (o: Omit<Order, 'client_id'>, tier: Tier, stake: bigint) => {
    const id = `o${++orderSeq}`;
    orders.push({ ...o, client_id: id });
    pending.set(id, { mint: o.mint, side: o.side, tier, stake });
  };
  const riskOn = markedEquity() >= EQUITY_FLOOR;

  // ---- exits and adds on held positions (event order irrelevant: sorted) ----
  for (const mint of [...held.keys()].sort()) {
    if (orders.length >= MAX_ORDERS) break;
    const pos = positions.get(mint);
    const h = held.get(mint)!;
    const c = coins.get(mint);
    if (!pos || !c || hasPending(mint, 'sell')) continue;
    const mark = markRatio(mint);
    if (mark > pos.bestMark) pos.bestMark = mark;
    const heldSlots = slot - pos.entrySlot;
    const sellAll = () => send(
      { side: 'sell', mint, token_amount: h.tokens.toString(), max_slippage_bps: SELL_SLIP_BPS },
      pos.tier, 0n,
    );

    if (c.creatorSold || c.complete) { sellAll(); continue; }

    if (pos.tier === 'core') {
      // Pyramid add on a proven winner, once, flow still in control.
      if (riskOn && !pos.added && !pos.tpDone && mark >= ADD_TRIGGER
        && !hasPending(mint, 'buy') && flowInControl(c, 0.2)) {
        const want = (pos.initialStake * ADD_FRACTION_NUM) / ADD_FRACTION_DEN;
        const cap = sizeCap(c);
        const amount = want < cap ? want : cap;
        if (amount >= MIN_TRIP && cash > amount + SOL / 100n) {
          send({ side: 'buy', mint, quote_lamports: amount.toString(), max_slippage_bps: BUY_SLIP_BPS }, 'core', amount);
          pos.added = true;
          continue;
        }
      }
      if (pos.added) {
        // Trailing exit replaces the half-TP once scaled.
        if (mark <= pos.bestMark * TRAIL_STOP || mark <= 0.94 || heldSlots >= 700) sellAll();
        continue;
      }
      if (!pos.tpDone && mark >= 1.10) {
        send(
          { side: 'sell', mint, token_amount: (h.tokens / 2n).toString(), max_slippage_bps: SELL_SLIP_BPS },
          'core', 0n,
        );
        pos.tpDone = true;
        continue;
      }
      if (mark <= 0.94 || heldSlots >= 450) { sellAll(); continue; }
      if (!pos.tpDone && heldSlots >= 60 && mark < 1.02) { sellAll(); continue; }
    } else if (pos.tier === 'scout') {
      if (mark >= 1.05 || mark <= 0.94 || heldSlots >= 90) sellAll();
    } else {
      if (mark >= 1.03 || mark <= 0.97 || heldSlots >= 25) sellAll();
    }
  }

  // ---- new entries, candidates in this batch's event order ----
  const committed = new Set<string>([...held.keys(), ...pendingBuyMints()]);
  let newPositions = 0;
  const tryBuy = (c: Coin, tier: Tier, stake: bigint): boolean => {
    if (orders.length >= MAX_ORDERS || newPositions >= 2) return false;
    if (committed.size >= MAX_OPEN || committed.has(c.mint)) return false;
    if (everBought.has(c.mint) || hasPending(c.mint, 'buy')) return false;
    const cap = sizeCap(c);
    const amount = stake < cap ? stake : cap;
    if (amount < MIN_TRIP) return false;
    if (cash < amount + SOL / 100n) return false;
    send({ side: 'buy', mint: c.mint, quote_lamports: amount.toString(), max_slippage_bps: BUY_SLIP_BPS }, tier, amount);
    committed.add(c.mint);
    newPositions++;
    return true;
  };

  if (riskOn) {
    for (const mint of touched) {
      const c = coins.get(mint);
      if (c && coreSignal(c, slot)) tryBuy(c, 'core', CORE_STAKE);
    }
    for (const mint of touched) {
      const c = coins.get(mint);
      if (c && scoutSignal(c, slot)) tryBuy(c, 'scout', SCOUT_STAKE);
    }
  }

  // ---- pacer: guardrail trips on a 6h clock ----
  const elapsed = firstSlot === null ? 0 : slot - firstSlot;
  const pacerTarget = Math.min(32, Math.floor(Math.max(0, elapsed - 4000) / 2000) + 1);
  const pacerOpen = [...positions.values()].filter((p) => p.tier === 'pacer').length
    + [...pending.values()].filter((p) => p.tier === 'pacer' && p.side === 'buy').length;
  if (elapsed > 4000 && committedTrips.size < pacerTarget && pacerOpen === 0) {
    for (const mint of touched) {
      const c = coins.get(mint);
      if (c && pacerSignal(c, slot) && tryBuy(c, 'pacer', PACER_STAKE)) break;
    }
  }

  return orders;
}

function applyFills(fills: any[]): void {
  for (const f of fills) {
    const p = pending.get(f.client_id);
    if (p) pending.delete(f.client_id);
    if (!p) continue; // harness closes (_complete/_flatten/_writeoff)
    if (f.side === 'buy') {
      if (f.status === 'filled') {
        everBought.add(f.mint);
        if (BigInt(f.quote_lamports) >= MIN_TRIP) committedTrips.add(f.mint);
        if (!positions.has(f.mint)) {
          positions.set(f.mint, {
            tier: p.tier, entrySlot: f.slot, initialStake: p.stake,
            added: false, tpDone: false, bestMark: 1,
          });
        }
      }
      // rejected/failed buys are forgotten: the coin may be retried later.
    }
  }
}

async function main(): Promise<void> {
  const decoder = new TextDecoder();
  let buf = '';
  for await (const chunk of process.stdin) {
    buf += decoder.decode(chunk as Uint8Array, { stream: true });
    let nl: number;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.type === 'hello') {
        cash = BigInt(msg.capital.lamports);
        continue;
      }
      if (msg.type === 'done') return;
      if (msg.type !== 'batch') continue;
      const slot: number = msg.slot;
      if (firstSlot === null) firstSlot = slot;
      applyFills(msg.fills ?? []);
      cash = BigInt(msg.account.cash_lamports);
      held.clear();
      for (const p of msg.account.positions) {
        const tokens = BigInt(p.token_amount);
        if (tokens > 0n) held.set(p.mint, { tokens, cost: BigInt(p.cost_lamports) });
      }
      for (const mint of [...positions.keys()]) {
        if (!held.has(mint) && !hasPending(mint, 'buy')) positions.delete(mint);
      }
      for (const m of msg.marks ?? []) {
        const c = getCoin(m.mint);
        const p = priceOf(m.virtual_quote_reserves, m.virtual_token_reserves);
        if (p > 0) c.price = p;
        c.realSol = Number(BigInt(m.real_quote_reserves)) / 1e9;
      }
      const touched: string[] = [];
      const seenTouched = new Set<string>();
      for (const e of msg.events ?? []) {
        const c = getCoin(e.mint);
        if (!seenTouched.has(e.mint)) { seenTouched.add(e.mint); touched.push(e.mint); }
        if (e.event === 'CreateEvent') {
          c.createdSlot = e.slot;
          c.creator = e.creator;
          c.createPrice = priceOf(e.virtual_quote_reserves, e.virtual_token_reserves);
          c.price = c.createPrice;
          c.realSol = 0;
        } else if (e.event === 'TradeEvent') {
          if (c.createdSlot === null && c.createPrice === 0) {
            c.createPrice = priceOf(e.virtual_quote_reserves, e.virtual_token_reserves);
          }
          if (!c.creator) c.creator = e.creator;
          c.price = priceOf(e.virtual_quote_reserves, e.virtual_token_reserves);
          c.realSol = Number(BigInt(e.real_quote_reserves)) / 1e9;
          if (!e.is_buy && e.user === c.creator) c.creatorSold = true;
          c.trades.push({ slot: e.slot, buy: e.is_buy, sol: Number(BigInt(e.quote_amount)) / 1e9, user: e.user });
          if (c.trades.length > 24) c.trades.splice(0, c.trades.length - 24);
          const r = ratio(c);
          if (r > 0) {
            c.hist.push({ slot: e.slot, ratio: r });
            while (c.hist.length && slot - c.hist[0].slot > 300) c.hist.shift();
          }
        } else if (e.event === 'CompleteEvent') {
          c.complete = true;
        }
      }
      const orders = decide(slot, touched);
      process.stdout.write(JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n');
    }
  }
}

await main();
