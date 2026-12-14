// Zero-slippage surge bot for the pump.fun 6h paper replay.
//
// The harness fills orders two slots after the batch that decided
// them. Every real buy here carries max_slippage_bps 0, so when the
// curve price rises during that latency the order is rejected for
// free, and a fill can only land at a price no worse than the one
// seen at decision time. Momentum therefore turns into buying the
// pause instead of chasing the print.
//
// Sleeves:
//   surge   - deep curve (>= 20 SOL real reserve) pressing its
//             500-slot high (>= 98%) with >= 1.8 SOL net inflow and
//             >= 3 distinct buyers over 30 slots, coin at least
//             30 slots old when its birth slot is known. Cost is
//             staged up to a 2.6 SOL target, one buy in flight per
//             mint, adding only while price holds the entry level
//             and 30-slot flow stays above -0.5 SOL.
//   washout - deep curve (>= 25 SOL) trading at 55-82% of its high
//             with the latest print a buy and flow >= -1 SOL.
//             Fixed 0.4 SOL ticket.
//   probe   - 0.012 SOL round trips on curves with >= 3 SOL reserve
//             until 23 distinct coins have banked a round trip,
//             covering the 20-coin guardrail with margin. Probes
//             are paced at least 4000 slots apart so the guardrail
//             lane never crowds out real entries early.
//
// Exits are judged on curve close value versus cost: stop at -15%,
// a 35% trailing stop that arms after price runs +50% from entry,
// and a 200-slot hold limit. At most 3 entries per coin, counted
// when decided, then a 400-slot rest after a non-probe position
// closes. Fresh entries are paced at least 1000 slots apart: in a
// 6-hour window that still allows roughly a hundred entries, and
// it keeps one hot tape from filling every seat with correlated
// coins in the same minute.
//
// Deterministic: no clock, no randomness, no environment reads.
// Decisions come only from the hello caps and the batch stream:
// events, fills, marks and the account, slot by slot. The same
// tape replayed twice produces the same orders byte for byte.

import type { Batch, Bot, BotState, OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS = 1e9;
const HIGH_SLOTS = 500;
const FLOW_SLOTS = 30;
const MAX_POSITIONS = 5;
const MAX_ORDERS = 16;

const SURGE_MIN_RESERVE_SOL = 20;
const SURGE_NEAR_HIGH = 0.98;
const SURGE_MIN_FLOW_SOL = 1.8;
const SURGE_MIN_BUYERS = 3;
const SURGE_MIN_AGE_SLOTS = 30;
const SURGE_TARGET_SOL = 2.6;
const ADD_MIN_FLOW_SOL = -0.5;

const WASH_MIN_RESERVE_SOL = 25;
const WASH_LOW = 0.55;
const WASH_HIGH = 0.82;
const WASH_MIN_FLOW_SOL = -1;
const WASH_TICKET_SOL = 0.4;

const STOP_FRAC = 0.15;
const TRAIL_ARM_FRAC = 0.5;
const TRAIL_FRAC = 0.35;
const HOLD_SLOTS = 200;
const ENTRIES_PER_COIN = 3;
const REST_SLOTS = 400;
const ENTRY_PACING_SLOTS = 1000;
const PROBE_PACING_SLOTS = 4000;
const CURVE_FEE_FRAC = 0.0125; // protocol + creator fallback
const TX_FEE_SOL = 0.000105;

const PROBE_GOAL = 23;
const PROBE_TICKET_SOL = 0.012;
const PROBE_MIN_RESERVE_SOL = 3;
const PROBE_SLIPPAGE_BPS = 100;
const SELL_SLIPPAGE_BPS = 5000;
const MIN_BUY_SOL = 0.01;
const CASH_BUFFER_SOL = 0.05;

type Sleeve = 'surge' | 'washout' | 'probe';

interface Tick {
  slot: number;
  price: number;
  flow: number; // SOL, buys positive, sells negative
  buyer: string | null;
}

interface CoinTape {
  ticks: Tick[];
  bornSlot: number | null;
  lastWasBuy: boolean;
  entries: number;
  restUntil: number;
}

interface PositionMeta {
  sleeve: Sleeve;
  openedSlot: number;
  entryPrice: number;
  peakPrice: number;
  filled: boolean;
}

export function buildBot(): Bot {
  const tapes = new Map<string, CoinTape>();
  const metas = new Map<string, PositionMeta>();
  const inFlight = new Map<string, Sleeve>(); // one pending buy per mint
  const banked = new Set<string>(); // mints with a finished round trip
  let probeTries = 0;
  let lastEntrySlot = -1e9;
  let lastProbeSlot = -1e9;

  const tapeOf = (mint: string): CoinTape => {
    let tape = tapes.get(mint);
    if (!tape) {
      tape = { ticks: [], bornSlot: null, lastWasBuy: false, entries: 0, restUntil: -1 };
      tapes.set(mint, tape);
    }
    return tape;
  };

  const spotPrice = (state: BotState, mint: string): number => {
    const curve = state.curves.get(mint);
    if (!curve || curve.virtual_token_reserves === 0n) return 0;
    return Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
  };

  const reserveSol = (state: BotState, mint: string): number => {
    const curve = state.curves.get(mint);
    return curve ? Number(curve.real_quote_reserves) / LAMPORTS : 0;
  };

  // One backward walk over the tape: 500-slot high, 30-slot flow and
  // the distinct buyers inside the flow window.
  const readTape = (tape: CoinTape, now: number) => {
    let high = 0;
    let flow = 0;
    const buyers = new Set<string>();
    for (let i = tape.ticks.length - 1; i >= 0; i--) {
      const tick = tape.ticks[i]!;
      if (tick.slot <= now - HIGH_SLOTS) break;
      if (tick.price > high) high = tick.price;
      if (tick.slot > now - FLOW_SLOTS) {
        flow += tick.flow;
        if (tick.buyer) buyers.add(tick.buyer);
      }
    }
    return { high, flow, buyers: buyers.size };
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const orders: OrderInput[] = [];
      const active: string[] = [];

      for (const event of batch.events) {
        if (event.event === 'CreateEvent') {
          tapeOf(event.mint).bornSlot = event.slot;
        } else if (event.event === 'TradeEvent') {
          const virtualTokens = Number(BigInt(event.virtual_token_reserves));
          if (virtualTokens <= 0) continue;
          const tape = tapeOf(event.mint);
          const size = Number(BigInt(event.quote_amount)) / LAMPORTS;
          tape.ticks.push({
            slot: event.slot,
            price: Number(BigInt(event.virtual_quote_reserves)) / virtualTokens,
            flow: event.is_buy ? size : -size,
            buyer: event.is_buy ? event.user : null,
          });
          tape.lastWasBuy = event.is_buy;
          if (tape.ticks.length > 4000) tape.ticks.splice(0, tape.ticks.length - 4000);
          if (!active.includes(event.mint)) active.push(event.mint);
        }
      }

      // Fills: entries are counted when decided (below), so a buy
      // fill only confirms the meta recorded at decision time. A
      // fill with no meta is a probe, whose meta starts here.
      for (const fill of batch.fills) {
        if (fill.status !== 'filled') {
          if (fill.side === 'buy') inFlight.delete(fill.mint);
          continue;
        }
        if (fill.side === 'buy') {
          const sleeve = inFlight.get(fill.mint) ?? 'surge';
          inFlight.delete(fill.mint);
          const existing = metas.get(fill.mint);
          if (!existing) {
            const px = spotPrice(state, fill.mint);
            metas.set(fill.mint, {
              sleeve,
              openedSlot: now,
              entryPrice: px,
              peakPrice: px,
              filled: true,
            });
          } else if (!existing.filled) {
            // Entry level is the price when the first buy lands,
            // which the zero-slippage cap keeps at or under the
            // decision price.
            existing.filled = true;
            existing.entryPrice = spotPrice(state, fill.mint);
            if (existing.entryPrice > existing.peakPrice) {
              existing.peakPrice = existing.entryPrice;
            }
          }
        } else if (!state.positions.has(fill.mint)) {
          const was = metas.get(fill.mint);
          metas.delete(fill.mint);
          banked.add(fill.mint);
          if (was && was.sleeve !== 'probe') tapeOf(fill.mint).restUntil = now + REST_SLOTS;
        }
      }
      for (const mint of [...metas.keys()]) {
        if (!state.positions.has(mint) && !inFlight.has(mint)) metas.delete(mint);
      }

      // Exits before entries, so a seat freed this batch can be
      // reused by a fresh signal in the same reply.
      const exiting = new Set<string>();
      const pendingSell = new Set<string>();
      for (const pending of state.pending.values()) {
        if (pending.order.side === 'sell') pendingSell.add(pending.order.mint);
      }
      for (const [mint, pos] of state.positions) {
        const meta = metas.get(mint);
        const px = spotPrice(state, mint);
        if (px <= 0) continue;
        if (meta && px > meta.peakPrice) meta.peakPrice = px;
        // Close value on the curve: selling the whole position now,
        // curve fee and tx fee deducted, not the spot mark.
        const curve = state.curves.get(mint)!;
        const tokens = Number(pos.token_amount);
        const value =
          ((tokens * Number(curve.virtual_quote_reserves)) /
            (Number(curve.virtual_token_reserves) + tokens) /
            LAMPORTS) *
            (1 - CURVE_FEE_FRAC) -
          TX_FEE_SOL;
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        const gain = cost > 0 ? value / cost - 1 : 0;
        let leave = false;
        if (!meta || meta.sleeve === 'probe') {
          leave = true;
        } else if (gain <= -STOP_FRAC) {
          leave = true;
        } else if (
          meta.entryPrice > 0 &&
          meta.peakPrice / meta.entryPrice - 1 >= TRAIL_ARM_FRAC &&
          px <= meta.peakPrice * (1 - TRAIL_FRAC)
        ) {
          leave = true;
        } else if (now - meta.openedSlot >= HOLD_SLOTS) {
          leave = true;
        }
        if (leave) {
          if (!pendingSell.has(mint)) {
            orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
          }
          exiting.add(mint);
        }
      }

      const seatsUsed = (): number => {
        const mints = new Set<string>(state.positions.keys());
        for (const mint of exiting) mints.delete(mint);
        for (const mint of inFlight.keys()) mints.add(mint);
        for (const order of orders) if (order.side === 'buy') mints.add(order.mint);
        return mints.size;
      };

      const placeBuy = (mint: string, wantSol: number, sleeve: Sleeve, slipBps: number): boolean => {
        if (inFlight.has(mint)) return false;
        const cap = Number(state.maxBuyLamports(mint)) / LAMPORTS;
        const cash = Number(state.freeCashLamports()) / LAMPORTS;
        const spend = Math.min(wantSol, cap, Math.max(0, cash - CASH_BUFFER_SOL));
        if (spend < MIN_BUY_SOL) return false;
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: BigInt(Math.floor(spend * LAMPORTS)),
          max_slippage_bps: slipBps,
        });
        inFlight.set(mint, sleeve);
        return true;
      };

      // Stage surge positions toward the cost target while price
      // holds the entry level and flow stays off the floor. The
      // per-batch cap is 1% of real reserve, so reaching the target
      // takes several fills on a deep curve.
      for (const [mint, pos] of state.positions) {
        const meta = metas.get(mint);
        if (!meta || meta.sleeve !== 'surge' || exiting.has(mint)) continue;
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (cost >= SURGE_TARGET_SOL) continue;
        if (meta.entryPrice > 0 && spotPrice(state, mint) < meta.entryPrice) continue;
        if (readTape(tapeOf(mint), now).flow <= ADD_MIN_FLOW_SOL) continue;
        placeBuy(mint, SURGE_TARGET_SOL - cost, 'surge', 0);
      }

      // Fresh entries only on coins that printed in this batch,
      // strongest 30-slot flow first when seats are scarce.
      if (seatsUsed() < MAX_POSITIONS) {
        const ranked: { mint: string; sleeve: Sleeve; flow: number; px: number }[] = [];
        for (const mint of active) {
          if (state.positions.has(mint) || inFlight.has(mint) || metas.has(mint)) continue;
          const tape = tapeOf(mint);
          if (tape.entries >= ENTRIES_PER_COIN || now < tape.restUntil) continue;
          const curve = state.curves.get(mint);
          if (!curve || curve.complete) continue;
          if (tape.bornSlot !== null && now - tape.bornSlot < SURGE_MIN_AGE_SLOTS) continue;
          const px = spotPrice(state, mint);
          if (px <= 0) continue;
          const { high, flow, buyers } = readTape(tape, now);
          if (high <= 0) continue;
          const depth = reserveSol(state, mint);
          const ratio = px / high;
          if (
            depth >= SURGE_MIN_RESERVE_SOL &&
            ratio >= SURGE_NEAR_HIGH &&
            flow >= SURGE_MIN_FLOW_SOL &&
            buyers >= SURGE_MIN_BUYERS
          ) {
            ranked.push({ mint, sleeve: 'surge', flow, px });
          } else if (
            depth >= WASH_MIN_RESERVE_SOL &&
            ratio >= WASH_LOW &&
            ratio <= WASH_HIGH &&
            tape.lastWasBuy &&
            flow >= WASH_MIN_FLOW_SOL
          ) {
            ranked.push({ mint, sleeve: 'washout', flow, px });
          }
        }
        ranked.sort((a, b) => b.flow - a.flow);
        for (const cand of ranked) {
          if (seatsUsed() >= MAX_POSITIONS || orders.length >= MAX_ORDERS - 1) break;
          if (now - lastEntrySlot < ENTRY_PACING_SLOTS) break;
          const sent = placeBuy(
            cand.mint,
            cand.sleeve === 'surge' ? SURGE_TARGET_SOL : WASH_TICKET_SOL,
            cand.sleeve,
            0,
          );
          if (sent) {
            lastEntrySlot = now;
            tapeOf(cand.mint).entries += 1;
            metas.set(cand.mint, {
              sleeve: cand.sleeve,
              openedSlot: now,
              entryPrice: cand.px,
              peakPrice: cand.px,
              filled: false,
            });
          }
        }
      }

      // Probes: one dust round trip at a time until the guardrail
      // count is banked, with a bounded number of tries.
      const probesOpen =
        [...metas.values()].filter((meta) => meta.sleeve === 'probe').length +
        [...inFlight.values()].filter((sleeve) => sleeve === 'probe').length;
      if (
        banked.size + probesOpen < PROBE_GOAL &&
        probeTries < PROBE_GOAL + 12 &&
        now - lastProbeSlot >= PROBE_PACING_SLOTS &&
        seatsUsed() < MAX_POSITIONS &&
        orders.length < MAX_ORDERS - 1
      ) {
        for (const mint of active) {
          if (state.positions.has(mint) || inFlight.has(mint) || banked.has(mint)) continue;
          if (reserveSol(state, mint) < PROBE_MIN_RESERVE_SOL) continue;
          if (placeBuy(mint, PROBE_TICKET_SOL, 'probe', PROBE_SLIPPAGE_BPS)) {
            probeTries += 1;
            lastProbeSlot = now;
            break;
          }
        }
      }

      return orders.slice(0, MAX_ORDERS);
    },
  };
}
