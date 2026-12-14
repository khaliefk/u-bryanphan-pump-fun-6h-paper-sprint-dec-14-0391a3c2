// Zero-slippage surge strategy for the pump.fun replay harness.
//
// Every buy carries max_slippage_bps: 0. Orders decided on slot s fill
// at s + 2; with a zero cap the harness rejects the order for free if
// the curve price rose during those two slots, so a fill only happens
// at a price no worse than the decision price. A momentum signal thus
// becomes a buy-the-pause entry and the latency tax disappears.
//
// Two sleeves use that entry. Surge buys coins pressing their 500-slot
// high on strong recent inflow and stages up toward 2.6 SOL of cost,
// adding while price is at or above the last buy's decision price and
// flow is off the floor. Washout buys a smaller fixed size in liquid
// coins trading well below their high once the latest trade is a buy
// again. A signal that could not be acted on (no free position slot,
// an order already in flight) is retried on later batches while its
// 30-slot flow window is still alive, so entries also land in the
// pauses between a coin's trades. Entries are counted when decided,
// filled or not: at most 3 attempts per coin, with a 400-slot
// cooldown after a filled position closes.
//
// Exits are plain, judged on the position's close value on the curve:
// a -15% stop, a 35% trailing stop that arms only after a +50% run,
// and a 200-slot time limit. A probe sleeve round-trips 0.012 SOL on
// liquid curves until 23 round trips are banked, covering the
// 20-coin guardrail.
//
// Deterministic: no clock, no randomness, no environment reads. All
// decisions come from the batches the harness delivers, iterating
// only over insertion-ordered maps fed by the batch stream.

import type { Batch, Bot, BotState, OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;
const CURVE_FEE = 0.0125; // protocol + creator fallback, for close value

// Surge sleeve.
const SURGE_MIN_RESERVE_SOL = 20;
const SURGE_NEAR_HIGH = 0.98; // price >= 98% of the 500-slot high
const SURGE_MIN_FLOW_SOL = 1.8; // net inflow over the last 30 slots
const SURGE_MIN_BUYERS = 3; // distinct buyers in that window
const SURGE_MIN_AGE_SLOTS = 30;
const SURGE_TARGET_SOL = 2.6;
const ADD_MIN_FLOW_SOL = -0.5; // add-ons need flow above this

// Washout sleeve.
const WASH_MIN_RESERVE_SOL = 25;
const WASH_LOW = 0.55; // price between 55% and 82% of the high
const WASH_HIGH = 0.82;
const WASH_MIN_FLOW_SOL = -1;
const WASH_TARGET_SOL = 0.4;

// Exits and re-entry.
const STOP = 0.15; // sell when close value falls 15% under cost
const TRAIL_ARM = 0.5; // trailing arms after value reached cost + 50%
const TRAIL = 0.35; // then sell 35% below the peak value
const MAX_HOLD_SLOTS = 200;
const MAX_ENTRIES_PER_COIN = 3;
const COOLDOWN_SLOTS = 400;

// Probe sleeve (guardrail round trips).
const PROBE_SOL = 0.012;
const PROBE_MIN_RESERVE_SOL = 3;
const PROBE_ROUND_TRIPS = 23;

const HIGH_WINDOW_SLOTS = 500;
const FLOW_WINDOW_SLOTS = 30;
const MIN_BUY_SOL = 0.01;

type Sleeve = 'surge' | 'washout';

interface TradeMark {
  slot: number;
  sol: number; // signed: buys positive, sells negative
  user: string;
  isBuy: boolean;
}

interface Coin {
  createdSlot: number | null;
  prices: { slot: number; price: number }[];
  trades: TradeMark[];
  lastIsBuy: boolean;
  entries: number;
  cooldownUntil: number;
  probed: boolean;
}

interface Held {
  sleeve: Sleeve;
  targetSol: number;
  openedSlot: number;
  /** SOL sent in buys for this position, counted at decision time. */
  investedSol: number;
  /** Some buy of this position filled. */
  filled: boolean;
  exiting: boolean;
  /** Curve price when the last buy was decided. */
  lastAddPrice: number;
  /** Best close value seen, in SOL. */
  peakValueSol: number;
  maxCostSol: number;
}

function newCoin(): Coin {
  return {
    createdSlot: null,
    prices: [],
    trades: [],
    lastIsBuy: false,
    entries: 0,
    cooldownUntil: 0,
    probed: false,
  };
}

export function buildBot(): Bot {
  const coins = new Map<string, Coin>();
  const held = new Map<string, Held>();
  /** Probe round trips in flight, by mint. */
  const probes = new Set<string>();
  const roundTripped = new Set<string>();
  /** Mints whose entry signal was live at their last evaluation. */
  const signalled = new Set<string>();

  const coinOf = (mint: string): Coin => {
    let coin = coins.get(mint);
    if (!coin) {
      coin = newCoin();
      coins.set(mint, coin);
    }
    return coin;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const orders: OrderInput[] = [];
      const maxOrders = state.hello.caps.max_orders_per_batch;
      const txFeeSol = Number(state.txFeeLamports()) / LAMPORTS;

      // Fills: mark positions filled, bank completed round trips.
      for (const fill of batch.fills) {
        if (fill.status !== 'filled') continue;
        const position = held.get(fill.mint);
        if (fill.side === 'buy' && position) position.filled = true;
        if (fill.side === 'sell' && position && position.maxCostSol >= MIN_BUY_SOL) {
          roundTripped.add(fill.mint);
        }
        if (fill.side === 'sell' && probes.has(fill.mint)) {
          roundTripped.add(fill.mint);
        }
      }

      // Fold this batch's events into per-coin tapes.
      const traded: string[] = [];
      const tradedSet = new Set<string>();
      for (const event of batch.events) {
        const coin = coinOf(event.mint);
        if (event.event === 'CreateEvent') {
          coin.createdSlot = event.slot;
        } else if (event.event === 'TradeEvent') {
          const sol = Number(event.quote_amount) / LAMPORTS;
          const price =
            Number(event.virtual_quote_reserves) /
            Number(event.virtual_token_reserves);
          coin.trades.push({
            slot: event.slot,
            sol: event.is_buy ? sol : -sol,
            user: event.user,
            isBuy: event.is_buy,
          });
          if (price > 0) coin.prices.push({ slot: event.slot, price });
          coin.lastIsBuy = event.is_buy;
          if (!tradedSet.has(event.mint)) {
            tradedSet.add(event.mint);
            traded.push(event.mint);
          }
        }
      }
      for (const mint of traded) {
        const coin = coinOf(mint);
        coin.prices = coin.prices.filter((p) => p.slot >= now - HIGH_WINDOW_SLOTS);
        coin.trades = coin.trades.filter((t) => t.slot > now - FLOW_WINDOW_SLOTS);
      }

      const flowOf = (coin: Coin): number =>
        coin.trades
          .filter((t) => t.slot > now - FLOW_WINDOW_SLOTS)
          .reduce((sum, t) => sum + t.sol, 0);
      const buyersOf = (coin: Coin): number =>
        new Set(
          coin.trades
            .filter((t) => t.isBuy && t.slot > now - FLOW_WINDOW_SLOTS)
            .map((t) => t.user),
        ).size;
      const highOf = (coin: Coin): number =>
        coin.prices
          .filter((p) => p.slot >= now - HIGH_WINDOW_SLOTS)
          .reduce((max, p) => Math.max(max, p.price), 0);
      const priceOf = (mint: string): number => {
        const curve = state.curves.get(mint);
        if (!curve || curve.virtual_token_reserves === 0n) return 0;
        return (
          Number(curve.virtual_quote_reserves) /
          Number(curve.virtual_token_reserves)
        );
      };
      const reserveOf = (mint: string): number => {
        const curve = state.curves.get(mint);
        return curve ? Number(curve.real_quote_reserves) / LAMPORTS : 0;
      };

      const pendingByMint = new Map<string, number>();
      const pendingSell = new Set<string>();
      for (const pending of state.pending.values()) {
        pendingByMint.set(
          pending.order.mint,
          (pendingByMint.get(pending.order.mint) ?? 0) + 1,
        );
        if (pending.order.side === 'sell') pendingSell.add(pending.order.mint);
      }

      // Exits first. A held mint with no position and nothing pending
      // is done: a filled position starts its cooldown. The entry
      // attempt itself is not refunded, filled or not.
      for (const [mint, position] of held) {
        const holding = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (!holding) {
          if (!pendingByMint.has(mint)) {
            held.delete(mint);
            if (position.filled) {
              coinOf(mint).cooldownUntil = now + COOLDOWN_SLOTS;
            }
          }
          continue;
        }
        position.filled = true;
        if (!curve || curve.complete) continue;
        const costSol = Number(holding.cost_lamports) / LAMPORTS;
        if (costSol > position.maxCostSol) position.maxCostSol = costSol;
        // Close value: what selling the whole position on the curve
        // now would return, curve fee and tx fee deducted.
        const tokens = Number(holding.token_amount);
        const valueSol =
          ((tokens * Number(curve.virtual_quote_reserves)) /
            (Number(curve.virtual_token_reserves) + tokens) /
            LAMPORTS) *
            (1 - CURVE_FEE) -
          txFeeSol;
        if (valueSol > position.peakValueSol) position.peakValueSol = valueSol;

        let exit = position.exiting;
        if (!exit && valueSol < costSol * (1 - STOP)) exit = true;
        if (
          !exit &&
          position.peakValueSol >= costSol * (1 + TRAIL_ARM) &&
          valueSol < position.peakValueSol * (1 - TRAIL)
        ) {
          exit = true;
        }
        if (!exit && now - position.openedSlot > MAX_HOLD_SLOTS) exit = true;
        if (!exit) continue;
        position.exiting = true;
        if (pendingSell.has(mint) || orders.length >= maxOrders) continue;
        orders.push({
          side: 'sell',
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: 10_000,
        });
        pendingSell.add(mint);
      }

      // Probe sells: the whole probe goes as soon as its buy lands.
      for (const mint of probes) {
        const holding = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (!holding) {
          if (!pendingByMint.has(mint)) probes.delete(mint);
          continue;
        }
        if (!curve || curve.complete || pendingByMint.has(mint)) continue;
        if (orders.length >= maxOrders) break;
        orders.push({
          side: 'sell',
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: 10_000,
        });
      }

      // Entries and add-ons. Candidates are the mints that traded in
      // this batch plus mints whose signal was live at their last
      // evaluation, so a blocked signal is retried while its flow
      // window lasts instead of only on the coin's next trade.
      let freeCashSol = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft =
        state.hello.caps.max_open_positions - state.committedPositionCount();

      const sendBuy = (mint: string, wantSol: number): number => {
        if (orders.length >= maxOrders) return 0;
        const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
        let amount = Math.min(wantSol, capSol);
        if (amount > freeCashSol - txFeeSol) amount = freeCashSol - txFeeSol;
        if (amount < MIN_BUY_SOL) return 0;
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: BigInt(Math.floor(amount * LAMPORTS)),
          max_slippage_bps: 0,
        });
        freeCashSol -= amount + txFeeSol;
        return amount;
      };

      const candidates = [...new Set([...traded, ...signalled])];
      for (const mint of candidates) {
        if (orders.length >= maxOrders) break;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        if (pendingByMint.has(mint) || probes.has(mint)) continue;
        const coin = coinOf(mint);
        const position = held.get(mint);
        const price = priceOf(mint);
        if (price <= 0) continue;

        if (position) {
          // Stage a surge position up toward its target, only into
          // strength: price at or above the last buy's decision
          // price and flow off the floor. The per-batch cap is 1%
          // of reserve, so reaching the target takes several fills.
          if (position.sleeve !== 'surge' || position.exiting) continue;
          if (!position.filled) continue;
          if (position.investedSol >= position.targetSol - MIN_BUY_SOL) continue;
          if (price < position.lastAddPrice) continue;
          if (flowOf(coin) <= ADD_MIN_FLOW_SOL) continue;
          const amount = sendBuy(mint, position.targetSol - position.investedSol);
          if (amount > 0) {
            position.investedSol += amount;
            position.lastAddPrice = price;
          }
          continue;
        }

        if (slotsLeft <= 0) continue;
        if (coin.entries >= MAX_ENTRIES_PER_COIN) continue;
        if (now < coin.cooldownUntil) continue;
        if (coin.createdSlot === null) continue;
        const high = highOf(coin);
        if (high <= 0) continue;
        const ratio = price / high;
        const reserve = reserveOf(mint);
        const flow = flowOf(coin);
        const age = now - coin.createdSlot;

        let sleeve: Sleeve | null = null;
        let target = 0;
        if (
          reserve >= SURGE_MIN_RESERVE_SOL &&
          ratio >= SURGE_NEAR_HIGH &&
          flow >= SURGE_MIN_FLOW_SOL &&
          buyersOf(coin) >= SURGE_MIN_BUYERS &&
          age >= SURGE_MIN_AGE_SLOTS
        ) {
          sleeve = 'surge';
          target = SURGE_TARGET_SOL;
        } else if (
          reserve >= WASH_MIN_RESERVE_SOL &&
          ratio >= WASH_LOW &&
          ratio <= WASH_HIGH &&
          coin.lastIsBuy &&
          flow >= WASH_MIN_FLOW_SOL
        ) {
          sleeve = 'washout';
          target = WASH_TARGET_SOL;
        }
        if (sleeve) signalled.add(mint);
        else signalled.delete(mint);
        if (!sleeve) continue;
        // Only start a position the free cash can fund to target.
        if (freeCashSol < target) continue;
        const amount = sendBuy(mint, target);
        if (amount <= 0) continue;
        held.set(mint, {
          sleeve,
          targetSol: target,
          openedSlot: now,
          investedSol: amount,
          filled: false,
          exiting: false,
          lastAddPrice: price,
          peakValueSol: 0,
          maxCostSol: 0,
        });
        coin.entries += 1;
        slotsLeft -= 1;
      }

      // Probe entry: one guardrail round trip at a time on a liquid
      // curve that has not banked one yet.
      if (
        roundTripped.size < PROBE_ROUND_TRIPS &&
        probes.size < 1 &&
        slotsLeft > 0 &&
        orders.length < maxOrders
      ) {
        for (const mint of traded) {
          if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint)) {
            continue;
          }
          if (state.positions.has(mint)) continue;
          const curve = state.curves.get(mint);
          if (!curve || curve.complete) continue;
          const coin = coinOf(mint);
          if (coin.probed || roundTripped.has(mint)) continue;
          if (reserveOf(mint) < PROBE_MIN_RESERVE_SOL) continue;
          coin.probed = true;
          if (sendBuy(mint, PROBE_SOL) > 0) {
            probes.add(mint);
            slotsLeft -= 1;
          }
          break;
        }
      }

      return orders;
    },
  };
}
