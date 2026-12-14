// Pump.fun 6H Paper Sprint (Dec 14) entry: a conservative momentum /
// graduation-push paper trader for the agent-fun/replay/v2 harness.
//
// Idea, in one paragraph: most fresh pump.fun curves die quietly, so this bot
// never snipes a create. It waits until a coin has already attracted real SOL
// (a few SOL of real reserve, a dozen-plus trades from several distinct
// buyers), is still climbing at a measured pace (up over its recent trades,
// but not vertical), and shows buy-side flow dominance with no creator dump.
// It then takes one small position per coin, capped by the harness size cap,
// and leaves on a fixed take-profit, a trailing stop once in profit, a hard
// stop-loss, a creator sell, a sell-pressure flip, or a time stop that
// recycles the slot. One round trip per coin, never a re-entry: the guardrail
// counts distinct coins, and a coin that already moved rarely offers the same
// edge twice. If the round-trip pace falls behind what a 6-hour window needs
// for the 20-coin guardrail, the entry bar lowers in steps instead of the bot
// sitting in cash and ranking below every guardrail-meeting entry.
//
// Determinism: no clock, no environment, no Math.random. Every decision is a
// pure function of the hello/batch stream; ties break on the mint string.

import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

// ---- sizing -----------------------------------------------------------------
// Stake per coin in lamports. The harness caps a reply's buys on one mint at
// 100 bps of its real SOL reserve, so the realised stake is min(STAKE, cap).
// 0.025 SOL against 10 SOL capital and at most 5 open positions keeps worst
// case exposure near 1% of capital, far inside the 50% drawdown guardrail:
// after ~125 bps curve fees each side plus 2-slot latency, pump.fun flow is
// a negative-expectancy game for a chaser, so the stake stays small and the
// trade count paced; the upside comes from the exit asymmetry, not size.
const STAKE_LAMPORTS = LAMPORTS_PER_SOL / 40n; // 0.025 SOL
// Never buy below this: the guardrail round trip needs >= 0.01 SOL, and a
// dust position pays the same tx fees for a fraction of the move.
const MIN_BUY_LAMPORTS = (LAMPORTS_PER_SOL * 3n) / 200n; // 0.015 SOL
const BUY_SLIPPAGE_BPS = 800;
const SELL_SLIPPAGE_BPS = 3000; // exits must fill; price already moved

// ---- entry bar (normal regime) ----------------------------------------------
const MIN_REAL_SOL = 1.5; // real reserve already in the curve
const MAX_REAL_SOL = 70; // near graduation (~85) the remaining curve upside is thin
const MIN_TRADES = 18;
const MIN_BUYERS = 10; // distinct buyer wallets seen
const RECENT = 20; // trades in the flow/momentum window
const MIN_BUY_SHARE = 0.65; // share of recent trades that are buys
const MIN_NET_FLOW_SOL = 0.8; // net buy SOL over the recent window
const MIN_MOMENTUM = 0.02; // price still rising over the window
const MAX_MOMENTUM = 0.65; // up more than 65% already: chasing a blow-off top
const MAX_AGE_SLOTS = 16_000; // ~1.8h at 0.4s/slot; older curves are stale
const MAX_WINDOW_SLOTS = 1_500; // the recent window must be recent in time too
const BIG_SELL_SOL = 0.7; // a sell this size in the last 3 trades vetoes entry
const MAX_BUYS_PER_BATCH = 2;
// Established coins (real reserve above this) must be off their peak: buying
// a second wave after a pullback, not the first vertical leg, is what keeps
// the 2-slot latency from handing us the top tick.
const PULLBACK_REAL_SOL = 8;
const PULLBACK_MAX_OF_PEAK = 0.92;

// ---- exit rules ---------------------------------------------------------------
const TAKE_PROFIT = 0.45; // +45% estimated net of curve fees: bank it
const TRAIL_ARM = 0.18; // trailing stop arms once up 18%
const TRAIL_GIVEBACK = 0.14; // and exits after giving back 14 points from peak
const STOP_LOSS = -0.1;
const STALE_SLOTS = 1_200; // ~8 min going nowhere: recycle the slot
const MAX_HOLD_SLOTS = 6_000; // ~40 min hard cap; winners need room to run

// ---- guardrail pace -------------------------------------------------------------
// Final window is 6 hours (~54k slots). Aim for 24 completed round trips so
// the 20-coin guardrail holds with margin; if pace lags, loosen in steps.
const TARGET_ROUND_TRIPS = 24;
const WINDOW_SLOTS = 54_000;

interface TradeTick {
  slot: number;
  isBuy: boolean;
  sol: number;
  price: number;
}

interface CoinStats {
  creator: string | null;
  createdSlot: number | null;
  firstSlot: number;
  lastSlot: number;
  trades: number;
  buyers: Set<string>;
  creatorSold: boolean;
  peakPrice: number;
  recent: TradeTick[];
}

interface EntryInfo {
  slot: number; // slot the buy filled
  peak: number; // best estimated net return seen since entry
}

const coins = new Map<string, CoinStats>();
const entered = new Set<string>(); // mints bought or with a buy in flight
const cooldownUntil = new Map<string, number>(); // mint -> slot, after a failed buy
const entries = new Map<string, EntryInfo>();
let firstSlot: number | null = null;
let roundTrips = 0;

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

function statsFor(mint: string, slot: number): CoinStats {
  let s = coins.get(mint);
  if (s === undefined) {
    s = {
      creator: null,
      createdSlot: null,
      firstSlot: slot,
      lastSlot: slot,
      trades: 0,
      buyers: new Set(),
      creatorSold: false,
      peakPrice: 0,
      recent: [],
    };
    coins.set(mint, s);
    // Bound memory on a long window: drop the stalest non-held coins.
    if (coins.size > 4000) {
      for (const [m, v] of coins) {
        if (coins.size <= 3500) break;
        if (!entered.has(m) && slot - v.lastSlot > 20_000) coins.delete(m);
      }
    }
  }
  return s;
}

/** How far behind the guardrail pace we are: 0 = on pace, 1/2 = loosen. */
function loosenLevel(slot: number): number {
  if (firstSlot === null) return 0;
  const elapsed = slot - firstSlot;
  const done = roundTrips + entries.size;
  if (done >= TARGET_ROUND_TRIPS) return 0;
  const expected = (elapsed / WINDOW_SLOTS) * TARGET_ROUND_TRIPS;
  if (elapsed > 42_000 && done < 20) return 2;
  if (elapsed > 18_000 && done < expected * 0.55) return 1;
  return 0;
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    if (firstSlot === null) firstSlot = slot;
    const orders: OrderInput[] = [];
    const touched = new Set<string>();

    // Fold this batch's events into per-coin stats (state already has curves).
    for (const e of batch.events) {
      const s = statsFor(e.mint, e.slot);
      s.lastSlot = e.slot;
      if (e.event === 'CreateEvent') {
        s.creator = e.creator;
        s.createdSlot = e.slot;
      } else if (e.event === 'TradeEvent') {
        s.trades += 1;
        if (e.is_buy && s.buyers.size < 300) s.buyers.add(e.user);
        if (!e.is_buy && s.creator !== null && e.user === s.creator) s.creatorSold = true;
        const px = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        if (px > s.peakPrice) s.peakPrice = px;
        s.recent.push({
          slot: e.slot,
          isBuy: e.is_buy,
          sol: Number(BigInt(e.sol_amount)) / 1e9,
          price: px,
        });
        if (s.recent.length > 48) s.recent.splice(0, s.recent.length - 48);
        touched.add(e.mint);
      }
    }

    // Book-keep fills: entries open on buy fills, round trips close on sells.
    for (const f of batch.fills) {
      if (f.side === 'buy') {
        if (f.status === 'filled') {
          if (!entries.has(f.mint)) entries.set(f.mint, { slot: f.slot, peak: 0 });
        } else {
          // Rejected/failed buys may be retried later, after a cooldown.
          entered.delete(f.mint);
          cooldownUntil.set(f.mint, slot + 2_500);
        }
      } else if (f.status === 'filled' && entries.has(f.mint)) {
        entries.delete(f.mint);
        roundTrips += 1;
      }
    }

    const pendingSells = new Set<string>();
    for (const p of state.pending.values()) {
      if (p.order.side === 'sell') pendingSells.add(p.order.mint);
    }

    // ---- exits first: freeing a slot matters more than a new entry --------
    for (const [mint, holding] of state.positions) {
      if (pendingSells.has(mint) || orders.length >= state.hello.caps.max_orders_per_batch) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue; // harness closes completes
      const info = entries.get(mint) ?? { slot, peak: 0 };
      entries.set(mint, info);
      // Estimated net return if sold now: constant-product sell value, less
      // ~125 bps curve fees, against the recorded cost (fees included).
      const tokens = holding.token_amount;
      const gross =
        (Number(tokens) * Number(curve.virtual_quote_reserves)) /
        (Number(curve.virtual_token_reserves) + Number(tokens));
      const estNet = gross * (1 - 0.0125);
      const ret = holding.cost_lamports > 0n ? estNet / Number(holding.cost_lamports) - 1 : 0;
      if (ret > info.peak) info.peak = ret;
      const held = slot - info.slot;
      const s = coins.get(mint);

      let sell = false;
      if (ret >= TAKE_PROFIT) sell = true;
      else if (ret <= STOP_LOSS) sell = true;
      else if (info.peak >= TRAIL_ARM && ret <= info.peak - TRAIL_GIVEBACK) sell = true;
      else if (s !== undefined && s.creatorSold) sell = true;
      else if (held >= MAX_HOLD_SLOTS) sell = true;
      else if (held >= STALE_SLOTS && ret > STOP_LOSS && ret < 0.02) sell = true;
      else if (s !== undefined && ret < 0.08) {
        // Sell-pressure flip: recent flow turned decisively negative.
        const last5 = s.recent.slice(-5);
        let buySol = 0;
        let sellSol = 0;
        for (const t of last5) {
          if (t.isBuy) buySol += t.sol;
          else sellSol += t.sol;
        }
        if (last5.length >= 4 && sellSol > buySol * 2 && sellSol > 0.4) sell = true;
      }
      if (sell) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: tokens,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
        pendingSells.add(mint);
      }
    }

    // ---- entries ------------------------------------------------------------
    const level = loosenLevel(slot);
    const minReal = level === 2 ? 1.2 : level === 1 ? 1.2 : MIN_REAL_SOL;
    const minTrades = level === 2 ? 6 : level === 1 ? 12 : MIN_TRADES;
    const minBuyers = level === 2 ? 3 : level === 1 ? 6 : MIN_BUYERS;
    const minBuyShare = level === 2 ? 0.45 : level === 1 ? 0.55 : MIN_BUY_SHARE;
    const minMomentum = level === 2 ? -0.05 : level === 1 ? 0.0 : MIN_MOMENTUM;
    const minBuy = level === 2 ? (LAMPORTS_PER_SOL * 3n) / 250n : MIN_BUY_LAMPORTS; // 0.012 / 0.015

    let slotsFree =
      state.hello.caps.max_open_positions - state.committedPositionCount() + pendingSells.size;
    // A pending sell has not freed its slot yet for the harness position cap,
    // so only count positions actually committed against new buys.
    slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
    // Pace cap: every extra round trip pays ~2.5% curve fees plus latency
    // slippage, so trade count is a cost, not a virtue. Spread roughly 32
    // entries over the 6-hour window (front-loaded a little); the loosen
    // levels above override this only when the guardrail itself is at risk.
    const elapsed = firstSlot === null ? 0 : slot - firstSlot;
    const paceCap = 6 + (elapsed / WINDOW_SLOTS) * 26;
    if (level === 0 && roundTrips + state.committedPositionCount() >= paceCap) {
      slotsFree = 0;
    }
    let free = state.freeCashLamports();
    const tx = state.txFeeLamports();
    let buys = 0;

    interface Candidate {
      mint: string;
      score: number;
      amount: bigint;
    }
    const candidates: Candidate[] = [];

    for (const mint of touched) {
      if (entered.has(mint) || state.positions.has(mint)) continue;
      const cd = cooldownUntil.get(mint);
      if (cd !== undefined && slot < cd) continue;
      const curve = state.curves.get(mint);
      const s = coins.get(mint);
      if (curve === undefined || s === undefined || curve.complete) continue;
      if (s.creatorSold) continue;
      const realSol = Number(curve.real_quote_reserves) / 1e9;
      if (realSol < minReal || realSol > MAX_REAL_SOL) continue;
      if (s.trades < minTrades || s.buyers.size < minBuyers) continue;
      const born = s.createdSlot ?? s.firstSlot;
      if (slot - born > MAX_AGE_SLOTS) continue;
      const recent = s.recent.slice(-RECENT);
      if (recent.length < Math.min(10, minTrades)) continue;
      let buyCount = 0;
      let netFlow = 0;
      for (const t of recent) {
        if (t.isBuy) {
          buyCount += 1;
          netFlow += t.sol;
        } else {
          netFlow -= t.sol;
        }
      }
      const buyShare = buyCount / recent.length;
      if (buyShare < minBuyShare) continue;
      if (level === 0 && netFlow < MIN_NET_FLOW_SOL) continue;
      const first = recent[0];
      const last = recent[recent.length - 1];
      if (first === undefined || last === undefined || first.price <= 0) continue;
      if (level === 0 && last.slot - first.slot > MAX_WINDOW_SLOTS) continue;
      const momentum = last.price / first.price - 1;
      if (momentum < minMomentum || momentum > MAX_MOMENTUM) continue;
      if (
        level === 0 &&
        realSol > PULLBACK_REAL_SOL &&
        s.peakPrice > 0 &&
        last.price > s.peakPrice * PULLBACK_MAX_OF_PEAK
      ) {
        continue;
      }
      // No fresh whale dump into our entry.
      let veto = false;
      for (const t of s.recent.slice(-3)) {
        if (!t.isBuy && t.sol >= BIG_SELL_SOL) veto = true;
      }
      if (veto) continue;
      const cap = state.maxBuyLamports(mint);
      if (cap < minBuy) continue;
      const amount = cap < STAKE_LAMPORTS ? cap : STAKE_LAMPORTS;
      // Score: momentum quality tempered by flow dominance and depth. The
      // log term prefers coins with real money behind them without letting
      // late-stage size swamp a cleaner early move.
      const score =
        Math.min(momentum, 0.6) * buyShare * Math.log10(1 + realSol) +
        Math.min(netFlow, 3) * 0.02;
      candidates.push({ mint, score, amount });
    }

    candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
    for (const c of candidates) {
      if (buys >= MAX_BUYS_PER_BATCH || slotsFree <= 0) break;
      if (orders.length >= state.hello.caps.max_orders_per_batch) break;
      if (free < c.amount + tx) continue;
      orders.push({
        side: 'buy',
        mint: c.mint,
        quote_lamports: c.amount,
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      entered.add(c.mint);
      free -= c.amount + tx;
      slotsFree -= 1;
      buys += 1;
    }

    return orders;
  },
});
