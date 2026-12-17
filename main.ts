// Flow-gated pullback scalper for the pump.fun 6-hour paper replay.
//
// Thesis, in one paragraph: most fresh bonding curves are noise or a bundled
// launch being dumped, so this bot never snipes a create. It waits for a
// curve to prove that real money arrived (a few SOL of real reserve, many
// distinct buyers, net inflow on the recent tape), then only buys a
// pullback from that curve's own peak -- paying the dip price of something
// already shown to attract flow, instead of chasing the vertical leg where
// the 1%-of-reserve size cap and two-slot latency hurt most. Exits are
// mechanical: a fixed take-profit, a hard stop, a trailing give-back once
// the trade has been meaningfully green, and a time stop so a dead curve
// never squats in one of the five position slots.
//
// A separate, deliberately boring "pace" lane exists for the guardrail
// (a round trip of at least 0.01 SOL on at least 20 coins): if qualified
// pullbacks are arriving too slowly, it takes tiny momentum probes on the
// most liquid curves it has seen and leaves them quickly. The probe lane
// is sized so its worst case is a rounding error next to one real trade.
//
// Everything is a pure function of the batch stream: no clock, no
// randomness, no I/O. Iteration is over insertion-ordered maps and the
// current batch's own events, so two graded runs agree byte for byte.

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// ---- sizing ---------------------------------------------------------------
// The harness caps one reply's buys on a mint at 1% of its real reserve,
// so on a 10-35 SOL curve the cap itself (0.10-0.35 SOL) is the binding
// size and a 0.15 SOL ticket mostly just means "take the cap". Tickets
// stay small against the 10 SOL bankroll, which keeps the 50% drawdown
// guardrail far away even through a long losing streak.
const TICKET_SOL = 0.15;
const MIN_TICKET_SOL = 0.012; // safely above the 0.01 round-trip floor
const PROBE_SOL = 0.015;
const CASH_FLOOR_SOL = 0.35; // never spend the last of the bankroll

// ---- entry gates ----------------------------------------------------------
const MIN_REAL_SOL = 10.0; // real money has arrived, in size
const MAX_REAL_SOL = 35.0; // past this the curve is late / near migration
const MIN_AGE_SLOTS = 120; // ~48s: skip the bundled-launch dump window
const MAX_AGE_SLOTS = 26000; // stale curves rarely restart in-window
const MIN_TRADES = 60;
const MIN_BUYERS = 25; // distinct buyers on the recent tape
const PULLBACK_MIN = 0.03; // price at least 3% under its peak ...
const PULLBACK_MAX = 0.15; // ... but not a collapse (rug in progress)
const TAPE_SLOTS = 900; // recent-flow window, ~6 minutes
const MIN_NET_INFLOW_SOL = 2.0; // net buy flow over the tape window
const MAX_SELL_SHARE = 0.45; // sells must not dominate recent volume
const CREATOR_SELL_VETO_SLOTS = 1500; // creator sold recently: walk away

// ---- exits ----------------------------------------------------------------
const TAKE_PROFIT = 0.24; // +24% on cost, after estimated sell fees
const STOP_LOSS = -0.1; // -10% on cost
const TRAIL_ARM = 0.1; // once +10% green, protect the trade
const TRAIL_FLOOR = 0.03; // ... by leaving if it fades back to +3%
const TRAIL_GIVEBACK = 0.11; // ... or gives back 11 points from its peak
const MAX_HOLD_SLOTS = 2200; // ~15 minutes, then free the slot
const PROBE_MAX_HOLD_SLOTS = 500;
const COOLDOWN_SLOTS = 1800; // per mint after an exit
const MAX_ENTRIES_PER_MINT = 2;

// ---- pace lane ------------------------------------------------------------
const TARGET_MINTS = 26; // guardrail is 20; aim above it with margin
const WINDOW_SLOTS = 54000; // the final window is 6 hours of slots

interface TapeTrade {
  slot: number;
  sol: number;
  buy: boolean;
  user: string;
}

interface Coin {
  mint: string;
  createdSlot: number | null;
  firstSlot: number;
  peakPrice: number;
  lastPrice: number;
  realSol: number;
  trades: number;
  tape: TapeTrade[];
  creator: string | null;
  creatorSoldSlot: number;
  entries: number;
  cooldownUntil: number;
  complete: boolean;
}

interface Held {
  entrySlot: number;
  peakReturn: number;
  probe: boolean;
}

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
const pendingKind = new Map<string, 'buy' | 'probe' | 'sell'>();
const roundTripped = new Set<string>();
let firstSlot = -1;
let ordersThisBatch = 0;

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken <= 0n) return 0;
  // Scale by 1e12 first so the float keeps useful precision.
  return Number((virtualQuote * 1_000_000_000_000n) / virtualToken) / 1e12;
}

function coinFor(mint: string, slot: number): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = {
      mint,
      createdSlot: null,
      firstSlot: slot,
      peakPrice: 0,
      lastPrice: 0,
      realSol: 0,
      trades: 0,
      tape: [],
      creator: null,
      creatorSoldSlot: -1_000_000,
      entries: 0,
      cooldownUntil: 0,
      complete: false,
    };
    coins.set(mint, c);
  }
  return c;
}

// Estimated SOL back from selling `tokens` into the curve now, net of the
// protocol+creator fee share. Constant-product: quote out before fees is
// x*t/(y+t) on the virtual reserves; fees shave roughly 1.25%.
function sellValueSol(state: BotState, mint: string, tokens: bigint): number {
  const curve = state.curves.get(mint);
  if (!curve || tokens <= 0n) return 0;
  const x = Number(curve.virtual_quote_reserves) / SOL;
  const y = Number(curve.virtual_token_reserves);
  const t = Number(tokens);
  if (y <= 0 || x <= 0) return 0;
  const gross = (x * t) / (y + t);
  const feeBps = state.hello.fees.protocol_bps_fallback + state.hello.fees.creator_bps_fallback;
  return gross * (1 - feeBps / 10_000);
}

function tapeStats(c: Coin, slot: number): { net: number; sellShare: number; buyers: number; volume: number } {
  let net = 0;
  let buyVol = 0;
  let sellVol = 0;
  const buyers = new Set<string>();
  for (const t of c.tape) {
    if (slot - t.slot > TAPE_SLOTS) continue;
    if (t.buy) {
      buyVol += t.sol;
      net += t.sol;
      buyers.add(t.user);
    } else {
      sellVol += t.sol;
      net -= t.sol;
    }
  }
  const volume = buyVol + sellVol;
  return { net, sellShare: volume > 0 ? sellVol / volume : 1, buyers: buyers.size, volume };
}

function ingest(batch: Batch): Set<string> {
  const touched = new Set<string>();
  for (const e of batch.events) {
    const c = coinFor(e.mint, e.slot);
    touched.add(e.mint);
    if (e.event === 'CreateEvent') {
      c.createdSlot = e.slot;
      c.creator = e.creator;
      c.lastPrice = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      c.peakPrice = Math.max(c.peakPrice, c.lastPrice);
    } else if (e.event === 'TradeEvent') {
      c.trades += 1;
      c.realSol = Number(BigInt(e.real_quote_reserves)) / SOL;
      c.lastPrice = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      if (c.lastPrice > c.peakPrice) c.peakPrice = c.lastPrice;
      if (c.creator === null) c.creator = e.creator;
      const sol = Number(BigInt(e.quote_amount)) / SOL;
      c.tape.push({ slot: e.slot, sol, buy: e.is_buy, user: e.user });
      if (c.tape.length > 400) c.tape.splice(0, c.tape.length - 400);
      if (!e.is_buy && c.creator !== null && e.user === c.creator) {
        c.creatorSoldSlot = e.slot;
      }
    } else {
      c.complete = true;
    }
  }
  // Fills tell us which lane a position came from and when a round trip
  // on a mint is complete (for the pace lane's accounting).
  for (const f of batch.fills) {
    const kind = pendingKind.get(f.client_id);
    if (kind) pendingKind.delete(f.client_id);
    if (f.status !== 'filled') continue;
    if (f.side === 'buy') {
      held.set(f.mint, { entrySlot: f.slot, peakReturn: 0, probe: kind === 'probe' });
      const c = coins.get(f.mint);
      if (c) c.entries += 1;
    } else {
      held.delete(f.mint);
      roundTripped.add(f.mint);
      const c = coins.get(f.mint);
      if (c) c.cooldownUntil = f.slot + COOLDOWN_SLOTS;
    }
  }
  return touched;
}

function exitReason(state: BotState, mint: string, slot: number): string | null {
  const pos = state.positions.get(mint);
  const h = held.get(mint);
  if (!pos || !h) return null;
  const cost = Number(pos.cost_lamports) / SOL;
  if (cost <= 0) return null;
  const value = sellValueSol(state, mint, pos.token_amount);
  const ret = value / cost - 1;
  if (ret > h.peakReturn) h.peakReturn = ret;
  const age = slot - h.entrySlot;
  if (ret >= TAKE_PROFIT) return 'take-profit';
  if (ret <= STOP_LOSS) return 'stop-loss';
  if (h.peakReturn >= TRAIL_ARM && (ret <= TRAIL_FLOOR || h.peakReturn - ret >= TRAIL_GIVEBACK)) {
    return 'trailing';
  }
  const c = coins.get(mint);
  if (c && slot - c.creatorSoldSlot < 60 && ret > -0.02) return 'creator-sold';
  if (h.probe && age >= PROBE_MAX_HOLD_SLOTS) return 'probe-time';
  if (age >= MAX_HOLD_SLOTS && ret < TRAIL_ARM) return 'time-stop';
  if (age >= MAX_HOLD_SLOTS * 2) return 'hard-time-stop';
  return null;
}

function qualifies(c: Coin, slot: number): boolean {
  if (c.complete || c.entries >= MAX_ENTRIES_PER_MINT) return false;
  if (slot < c.cooldownUntil) return false;
  const born = c.createdSlot ?? c.firstSlot;
  const age = slot - born;
  if (age < MIN_AGE_SLOTS || age > MAX_AGE_SLOTS) return false;
  if (c.trades < MIN_TRADES) return false;
  if (c.realSol < MIN_REAL_SOL || c.realSol > MAX_REAL_SOL) return false;
  if (slot - c.creatorSoldSlot < CREATOR_SELL_VETO_SLOTS) return false;
  if (c.peakPrice <= 0 || c.lastPrice <= 0) return false;
  const pullback = 1 - c.lastPrice / c.peakPrice;
  if (pullback < PULLBACK_MIN || pullback > PULLBACK_MAX) return false;
  const tape = tapeStats(c, slot);
  if (tape.net < MIN_NET_INFLOW_SOL) return false;
  if (tape.sellShare > MAX_SELL_SHARE) return false;
  if (tape.buyers < MIN_BUYERS) return false;
  return true;
}

// Pace check: are distinct-mint round trips arriving fast enough to clear
// the 20-coin guardrail inside the window? Early on, demand a lead; the
// required pace eases as the window runs down only if we are ahead.
function paceBehind(slot: number): boolean {
  if (firstSlot < 0) return false;
  const elapsed = Math.max(0, slot - firstSlot);
  const done = roundTripped.size + held.size;
  if (done >= TARGET_MINTS) return false; // guardrail already covered
  // Cap the expectation at the target: a window longer than the final's
  // six hours (the dev window is a full day) must not keep the probe lane
  // firing forever once the guardrail count is in hand.
  const expected = Math.min(TARGET_MINTS, (TARGET_MINTS * elapsed) / WINDOW_SLOTS);
  return done < expected - 2 && elapsed > 3000;
}

function probeCandidate(slot: number): Coin | null {
  // Most liquid curve with live buy flow that we have not round-tripped,
  // is not held, and is not obviously collapsing. Probes are guardrail
  // insurance, so liquidity and flow matter more than price shape.
  let best: Coin | null = null;
  let bestScore = 0;
  for (const c of coins.values()) {
    if (c.complete || held.has(c.mint) || roundTripped.has(c.mint)) continue;
    if (c.entries >= MAX_ENTRIES_PER_MINT || slot < c.cooldownUntil) continue;
    if (c.realSol < 1.5 || c.realSol > MAX_REAL_SOL) continue;
    if (slot - c.creatorSoldSlot < CREATOR_SELL_VETO_SLOTS) continue;
    const tape = tapeStats(c, slot);
    if (tape.net <= 0 || tape.buyers < 6) continue;
    const score = c.realSol + tape.net * 4;
    if (score > bestScore) {
      bestScore = score;
      best = c;
    }
  }
  return best;
}

function tryBuy(
  state: BotState,
  orders: OrderInput[],
  mint: string,
  wantSol: number,
  kind: 'buy' | 'probe',
): boolean {
  if (ordersThisBatch >= state.hello.caps.max_orders_per_batch) return false;
  if (state.committedPositionCount() + orders.filter((o) => o.side === 'buy').length >=
      state.hello.caps.max_open_positions) return false;
  const cap = Number(state.maxBuyLamports(mint)) / SOL;
  const size = Math.min(wantSol, cap * 0.95);
  if (size < MIN_TICKET_SOL) return false;
  const free = Number(state.freeCashLamports()) / SOL;
  const already = orders
    .filter((o) => o.side === 'buy')
    .reduce((s, o) => s + Number(o.quote_lamports) / SOL, 0);
  if (free - already - size < CASH_FLOOR_SOL) return false;
  const clientId = state.clientId();
  pendingKind.set(clientId, kind);
  orders.push({
    side: 'buy',
    client_id: clientId,
    mint,
    quote_lamports: BigInt(Math.floor(size * SOL)),
    // Two slots of latency on a fast curve: allow real movement, but not
    // a chase into a vertical candle (that would erase the pullback).
    max_slippage_bps: kind === 'probe' ? 900 : 600,
  });
  ordersThisBatch += 1;
  return true;
}

await runBot({
  onBatch(state, batch) {
    if (firstSlot < 0) firstSlot = batch.slot;
    ordersThisBatch = 0;
    const touched = ingest(batch);
    const orders: OrderInput[] = [];

    // Exits first: freeing a slot matters more than any new entry, and a
    // sell decided this batch still fills two slots later.
    for (const mint of [...held.keys()]) {
      if (ordersThisBatch >= state.hello.caps.max_orders_per_batch) break;
      if (!state.positions.has(mint)) continue;
      // A sell already in flight for this mint: wait for its fill.
      let sellPending = false;
      for (const p of state.pending.values()) {
        if (p.order.side === 'sell' && p.order.mint === mint) sellPending = true;
      }
      if (sellPending) continue;
      if (exitReason(state, mint, batch.slot) === null) continue;
      const pos = state.positions.get(mint)!;
      const clientId = state.clientId();
      pendingKind.set(clientId, 'sell');
      orders.push({
        side: 'sell',
        client_id: clientId,
        mint,
        token_amount: pos.token_amount,
        max_slippage_bps: 1500,
      });
      ordersThisBatch += 1;
    }

    // Entries: only curves that traded in this batch can newly qualify,
    // which keeps the per-batch work proportional to the tape.
    const candidates: Coin[] = [];
    for (const mint of touched) {
      if (held.has(mint)) continue;
      const c = coins.get(mint);
      if (c && qualifies(c, batch.slot)) candidates.push(c);
    }
    // Prefer deeper real reserves and stronger inflow when slots are scarce.
    candidates.sort((a, b) => b.realSol - a.realSol);
    for (const c of candidates) {
      tryBuy(state, orders, c.mint, TICKET_SOL, 'buy');
    }

    // Guardrail pace lane: one small probe at a time, only when behind.
    if (paceBehind(batch.slot) && orders.length === 0) {
      const probe = probeCandidate(batch.slot);
      if (probe) tryBuy(state, orders, probe.mint, PROBE_SOL, 'probe');
    }

    return orders;
  },
});
