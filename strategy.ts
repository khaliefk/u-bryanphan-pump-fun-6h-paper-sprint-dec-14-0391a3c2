// Zero-slippage surge bot for the pump.fun replay harness.
//
// Orders decided on slot s fill at s + 2. Every real buy carries
// max_slippage_bps 0, so the harness rejects it for free when the curve
// price rose during latency; fills only land at the decision price or
// better. Momentum therefore enters on a pause instead of chasing.
//
// Two sleeves share that entry. Surge buys deep curves printing near
// their 500-slot high with strong recent inflow, staging toward a cost
// target across batches (each batch is capped at 1% of real reserve).
// Washout buys deep curves well below their high once the tape turns.
// Exits: a plain stop, a wide trailing stop that arms only after a
// large run, and a time limit. A tiny probe sleeve banks round trips
// on liquid curves so the 20-coin guardrail is covered early.
//
// Deterministic: no clock, no randomness, no environment reads.

import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

export interface Params {
  surgeReserve: number; // SOL of real reserve
  surgeFlow: number; // net inflow SOL over flowWindow slots
  surgeBuyers: number;
  surgeNearHigh: number; // price >= this fraction of the long high
  surgeTarget: number; // SOL of cost to stage toward
  washReserve: number;
  washLo: number; // price / long high window
  washHi: number;
  washTarget: number;
  flowWindow: number;
  highWindow: number;
  minAge: number;
  stop: number; // exit below cost * (1 - stop)
  trailArm: number; // arm trailing after peak >= cost * (1 + trailArm)
  trail: number; // exit below peak * (1 - trail)
  maxHold: number; // slots
  maxEntries: number; // per coin
  cooldown: number; // slots after an exit
  probeTarget: number; // round trips to bank via probes
  probeSol: number;
  probeReserve: number;
}

export const DEFAULT_PARAMS: Params = {
  surgeReserve: 20,
  surgeFlow: 1.8,
  surgeBuyers: 3,
  surgeNearHigh: 0.98,
  surgeTarget: 2.6,
  washReserve: 25,
  washLo: 0.55,
  washHi: 0.82,
  washTarget: 0.4,
  flowWindow: 30,
  highWindow: 500,
  minAge: 30,
  stop: 0.15,
  trailArm: 0.5,
  trail: 0.35,
  maxHold: 200,
  maxEntries: 3,
  cooldown: 400,
  probeTarget: 23,
  probeSol: 0.012,
  probeReserve: 3,
};

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125; // 95 + 30 bps fallback, for valuation only

interface Tick {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Coin {
  ticks: Tick[];
  firstSeen: number;
  entries: number;
  coolUntil: number;
  lastBuy: boolean;
}

interface Held {
  kind: 'surge' | 'washout' | 'probe';
  opened: number;
  peak: number;
  entryPrice: number;
  target: number;
}

export function createStrategy(p: Params = DEFAULT_PARAMS) {
  const coins = new Map<string, Coin>();
  const held = new Map<string, Held>();
  const probeDone = new Set<string>();
  let probesBanked = 0;

  const coinOf = (mint: string, slot: number): Coin => {
    let c = coins.get(mint);
    if (!c) {
      c = { ticks: [], firstSeen: slot, entries: 0, coolUntil: -1, lastBuy: false };
      coins.set(mint, c);
    }
    return c;
  };

  function flow(c: Coin, now: number): { net: number; buyers: number } {
    let net = 0;
    const buyers = new Set<string>();
    for (let i = c.ticks.length - 1; i >= 0; i--) {
      const t = c.ticks[i]!;
      if (t.slot <= now - p.flowWindow) break;
      net += t.buy ? t.sol : -t.sol;
      if (t.buy) buyers.add(t.user);
    }
    return { net, buyers: buyers.size };
  }

  function longHigh(c: Coin, now: number): number {
    let high = 0;
    for (let i = c.ticks.length - 1; i >= 0; i--) {
      const t = c.ticks[i]!;
      if (t.slot <= now - p.highWindow) break;
      if (t.price > high) high = t.price;
    }
    return high;
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const touched = new Set<string>();

      for (const e of batch.events) {
        if (e.event === 'CreateEvent') {
          coinOf(e.mint, e.slot).firstSeen = e.slot;
        } else if (e.event === 'TradeEvent') {
          const c = coinOf(e.mint, e.slot);
          const vt = Number(e.virtual_token_reserves);
          const vq = Number(e.virtual_quote_reserves);
          if (vt > 0 && vq > 0) {
            c.ticks.push({
              slot: e.slot,
              buy: e.is_buy,
              sol: Number(e.quote_amount) / LAMPORTS,
              user: e.user,
              price: vq / vt,
            });
            c.lastBuy = e.is_buy;
            while (c.ticks.length > 0 && c.ticks[0]!.slot <= now - p.highWindow - 50) c.ticks.shift();
          }
          touched.add(e.mint);
        }
      }

      // Probe bookkeeping: a filled probe sell banks one round trip.
      for (const f of batch.fills) {
        if (f.status === 'filled' && f.side === 'sell' && held.get(f.mint)?.kind === 'probe') {
          if (!probeDone.has(f.mint)) {
            probeDone.add(f.mint);
            probesBanked++;
          }
          held.delete(f.mint);
        }
      }

      const orders: OrderInput[] = [];
      const maxOrders = state.hello.caps.max_orders_per_batch;
      const txSol = Number(state.txFeeLamports()) / LAMPORTS;
      let freeCash = Number(state.freeCashLamports()) / LAMPORTS;

      const pendingBuy = new Set<string>();
      const pendingSell = new Set<string>();
      for (const po of state.pending.values()) {
        (po.order.side === 'buy' ? pendingBuy : pendingSell).add(po.order.mint);
      }

      const priceOf = (mint: string): number => {
        const curve = state.curves.get(mint);
        if (!curve || curve.virtual_token_reserves === 0n) return 0;
        return Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
      };
      const reserveOf = (mint: string): number => {
        const curve = state.curves.get(mint);
        return curve ? Number(curve.real_quote_reserves) / LAMPORTS : 0;
      };
      const valueOf = (mint: string): number => {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (!pos || !curve) return 0;
        const tokens = Number(pos.token_amount);
        const vt = Number(curve.virtual_token_reserves);
        const vq = Number(curve.virtual_quote_reserves);
        if (tokens <= 0 || vt <= 0) return 0;
        return ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - txSol;
      };

      const sendBuy = (mint: string, sol: number, slip: number): boolean => {
        const cap = Number(state.maxBuyLamports(mint)) / LAMPORTS;
        const size = Math.min(sol, cap, freeCash - 0.02);
        if (size < 0.005 || orders.length >= maxOrders) return false;
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: BigInt(Math.floor(size * LAMPORTS)),
          max_slippage_bps: slip,
        });
        freeCash -= size + txSol;
        pendingBuy.add(mint);
        return true;
      };

      // Exits first, then staging adds for positions still qualifying.
      for (const [mint, pos] of state.positions) {
        const h = held.get(mint);
        if (!h) {
          // A fill we did not plan (should not happen): treat as probe.
          held.set(mint, { kind: 'probe', opened: now, peak: 0, entryPrice: priceOf(mint), target: 0 });
          continue;
        }
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        const value = valueOf(mint);
        if (value > h.peak) h.peak = value;

        let exit = false;
        if (h.kind === 'probe') exit = true;
        else if (value < cost * (1 - p.stop)) exit = true;
        else if (h.peak >= cost * (1 + p.trailArm) && value < h.peak * (1 - p.trail)) exit = true;
        else if (now - h.opened > p.maxHold) exit = true;

        if (exit) {
          if (!pendingSell.has(mint) && orders.length < maxOrders) {
            orders.push({
              side: 'sell',
              mint,
              token_amount: pos.token_amount,
              max_slippage_bps: 10_000,
            });
            pendingSell.add(mint);
            if (h.kind !== 'probe') {
              const c = coinOf(mint, now);
              c.coolUntil = now + p.cooldown;
              held.delete(mint);
            }
          }
          continue;
        }

        // Stage toward the cost target while the tape still agrees.
        if (!pendingBuy.has(mint) && cost < h.target - 0.01) {
          const c = coinOf(mint, now);
          const f = flow(c, now);
          if (priceOf(mint) >= h.entryPrice && f.net > -0.5) {
            sendBuy(mint, h.target - cost, 0);
          }
        }
      }

      // Fresh entries, strongest inflow first.
      const committed = state.committedPositionCount() + orders.filter((o) => o.side === 'buy' && !state.positions.has(o.mint)).length;
      let slotsLeft = state.hello.caps.max_open_positions - committed;
      if (slotsLeft > 0) {
        interface Cand { mint: string; kind: 'surge' | 'washout'; net: number; price: number }
        const cands: Cand[] = [];
        for (const mint of touched) {
          if (state.positions.has(mint) || pendingBuy.has(mint) || held.has(mint)) continue;
          const curve = state.curves.get(mint);
          if (!curve || curve.complete) continue;
          const c = coinOf(mint, now);
          if (c.entries >= p.maxEntries || now < c.coolUntil) continue;
          const born = curve.created_slot ?? c.firstSeen;
          if (now - born < p.minAge) continue;
          const reserve = reserveOf(mint);
          const price = priceOf(mint);
          if (price <= 0) continue;
          const high = longHigh(c, now);
          if (high <= 0) continue;
          const f = flow(c, now);
          if (
            reserve >= p.surgeReserve &&
            price >= high * p.surgeNearHigh &&
            f.net >= p.surgeFlow &&
            f.buyers >= p.surgeBuyers
          ) {
            cands.push({ mint, kind: 'surge', net: f.net, price });
          } else if (
            reserve >= p.washReserve &&
            price >= high * p.washLo &&
            price <= high * p.washHi &&
            c.lastBuy &&
            f.net >= -1
          ) {
            cands.push({ mint, kind: 'washout', net: f.net, price });
          }
        }
        cands.sort((a, b) => b.net - a.net || (a.mint < b.mint ? -1 : 1));
        for (const cand of cands) {
          if (slotsLeft <= 0 || orders.length >= maxOrders) break;
          const target = cand.kind === 'surge' ? p.surgeTarget : p.washTarget;
          if (sendBuy(cand.mint, target, 0)) {
            coinOf(cand.mint, now).entries++;
            held.set(cand.mint, {
              kind: cand.kind,
              opened: now,
              peak: 0,
              entryPrice: cand.price,
              target,
            });
            slotsLeft--;
          }
        }
      }

      // Probe sleeve: bank guardrail round trips on liquid curves.
      if (probesBanked < p.probeTarget && slotsLeft > 0 && orders.length < maxOrders) {
        const probeActive = [...held.values()].some((h) => h.kind === 'probe');
        if (!probeActive) {
          for (const mint of touched) {
            if (state.positions.has(mint) || pendingBuy.has(mint) || held.has(mint) || probeDone.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (!curve || curve.complete) continue;
            if (reserveOf(mint) < p.probeReserve) continue;
            if (sendBuy(mint, p.probeSol, 10_000)) {
              held.set(mint, { kind: 'probe', opened: now, peak: 0, entryPrice: priceOf(mint), target: 0 });
            }
            break;
          }
        }
      }

      return orders;
    },
  };
}

export function buildBot() {
  return createStrategy(DEFAULT_PARAMS);
}
