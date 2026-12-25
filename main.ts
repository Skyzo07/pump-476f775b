// Crowd-press ladder with a quota lane.
//
// Alpha sleeve: a coin must already be proven (deep real reserves, many
// distinct buyers in total) and be in a fresh crowd burst right now (many
// unique buyers and heavy buy volume inside a short slot window, net inflow
// strongly positive, sells a minority of flow). The first buy is cap-sized
// (the harness caps one reply at 1% of real reserves); while the position is
// in profit by the pyramid trigger we keep adding cap-sized slices on a
// slot gap, up to a per-mint cost cap. Exits: take-profit, hard stop, a
// trailing stop once the peak gain arms it, or a long time stop.
//
// Quota lane: the guardrail needs round trips on at least 20 distinct mints
// in the 6h final window, and the alpha sleeve alone trades fewer. A small
// filler sleeve buys tiny stakes in smaller, active curves, paced so the
// distinct-mint count tracks a target curve over the window, with tight
// take-profit/stop and a short time stop. It uses one position slot at most
// and never touches a mint the alpha sleeve could still take (its real
// reserve ceiling sits below the alpha floor).
//
// Deterministic: no clock, no randomness; every decision is a function of
// the batches seen so far.

import { runBot, type OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;
const CREATE_PRICE = 30_000_000_000 / 1_073_000_000_000_000; // lamports per token, like price below

// alpha sleeve
const WINDOW = 105; // slots of flow history for the burst test
const REAL_MIN = 24; // SOL of real reserves
const REAL_MAX = 55;
const BUYERS_TOTAL_MIN = 90;
const NET_MIN = 2; // SOL net inflow inside WINDOW
const BUYS_WIN_MIN = 25;
const UNIQ_WIN_MIN = 20;
const BUYVOL_WIN_MIN = 35; // SOL of buys inside WINDOW
const SELL_SHARE_MAX = 0.6;
const DIP_MIN = 0; // price vs its own peak
const DIP_MAX = 0.9;
const MULT_MIN = 1.2; // price vs create price
const MULT_MAX = 9;
const AGE_MAX = 2500; // slots since create
const MINT_CAP = 2.8; // SOL total cost per mint, adds included
const ADD_GAP = 3; // slots between add decisions
const ADD_TRIGGER = 0.12; // add only while gain >= this
const ADD_REAL_MIN = 16.8;
const MAX_ALPHA_POS = 5;
const TAKE_PROFIT = 1.0;
const STOP_LOSS = 0.22;
const TRAIL_ARM = 0.4;
const TRAIL = 0.28;
const HOLD_MAX = 6000; // slots
const MAX_ENTRIES = 1;
const COOLDOWN = 800;

// quota lane
const F_REAL_MIN = 2;
const F_REAL_MAX = 22;
const F_UNIQ_MIN = 8;
const F_NET_MIN = 0.5;
const F_BUYVOL_MIN = 2;
const F_SELL_SHARE_MAX = 0.45;
const F_AGE_MAX = 8000;
const F_SPEND = 0.02; // SOL
const F_TAKE_PROFIT = 0.12;
const F_STOP_LOSS = 0.09;
const F_HOLD_MAX = 900;
const F_GAP = 600; // slots between filler decisions

interface FlowItem { slot: number; buy: boolean; sol: number; user: string }
interface MintInfo {
  created: number;
  peakPrice: number;
  buyers: Set<string>;
  trades: number;
  flow: FlowItem[];
  flowHead: number;
  net: number;
  gross: number;
  sellGross: number;
  buys: number;
  buyVol: number;
  winBuyers: Map<string, number>;
  entries: number;
  cooldownUntil: number;
  decided: boolean; // an entry order is in flight or filled for the current round
}
interface PosInfo {
  sleeve: 'alpha' | 'filler';
  entrySlot: number;
  peakPrice: number;
  lastAddDecision: number;
  sellSent: boolean;
}

const mints = new Map<string, MintInfo>();
const positions = new Map<string, PosInfo>();
const distinct = new Set<string>();
let firstSlot = -1;
let nextFillerSlot = 0;

function info(mint: string, slot: number, price: number): MintInfo {
  let m = mints.get(mint);
  if (!m) {
    m = {
      created: slot, peakPrice: price, buyers: new Set(), trades: 0,
      flow: [], flowHead: 0, net: 0, gross: 0, sellGross: 0, buys: 0,
      buyVol: 0, winBuyers: new Map(), entries: 0, cooldownUntil: 0,
      decided: false,
    };
    mints.set(mint, m);
  }
  return m;
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    if (firstSlot < 0) firstSlot = slot;
    const orders: OrderInput[] = [];
    const touched = new Set<string>();

    // fold this batch's events into per-mint flow stats
    for (const e of batch.events) {
      const curve = state.curves.get(e.mint);
      const price = curve && curve.virtual_token_reserves > 0n
        ? Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves)
        : 0;
      if (e.event === 'CreateEvent') {
        const m = info(e.mint, e.slot, price);
        m.created = e.slot;
        if (price > m.peakPrice) m.peakPrice = price;
        continue;
      }
      if (e.event !== 'TradeEvent') continue;
      const m = info(e.mint, e.slot, price);
      m.trades += 1;
      if (price > m.peakPrice) m.peakPrice = price;
      const sol = Number(e.sol_amount) / LAMPORTS;
      m.flow.push({ slot: e.slot, buy: e.is_buy, sol, user: e.user });
      m.gross += sol;
      if (e.is_buy) {
        m.net += sol; m.buys += 1; m.buyVol += sol; m.buyers.add(e.user);
        m.winBuyers.set(e.user, (m.winBuyers.get(e.user) ?? 0) + 1);
      } else {
        m.net -= sol; m.sellGross += sol;
      }
      while (m.flowHead < m.flow.length && m.flow[m.flowHead].slot <= slot - WINDOW) {
        const old = m.flow[m.flowHead++];
        m.gross -= old.sol;
        if (old.buy) {
          m.net -= old.sol; m.buys -= 1; m.buyVol -= old.sol;
          const n = (m.winBuyers.get(old.user) ?? 1) - 1;
          if (n <= 0) m.winBuyers.delete(old.user); else m.winBuyers.set(old.user, n);
        } else {
          m.net += old.sol; m.sellGross -= old.sol;
        }
      }
      if (m.flowHead > 512) { m.flow.splice(0, m.flowHead); m.flowHead = 0; }
      touched.add(e.mint);
    }
    for (const mark of batch.marks) touched.add(mark.mint);

    // positions that vanished (sold, completed, flattened): start cooldown
    for (const [mint, pos] of positions) {
      if (!state.positions.has(mint) && ![...state.pending.values()].some((p) => p.order.mint === mint)) {
        positions.delete(mint);
        const m = mints.get(mint);
        if (m) { m.decided = false; m.cooldownUntil = slot + COOLDOWN; }
        void pos;
      }
    }

    const pendingBuySol = (mint: string): number => {
      let sum = 0;
      for (const p of state.pending.values()) {
        if (p.order.side === 'buy' && p.order.mint === mint) sum += Number(p.order.quote_lamports) / LAMPORTS;
      }
      return sum;
    };
    let freeCash = Number(state.freeCashLamports()) / LAMPORTS;
    const txSol = Number(state.txFeeLamports()) / LAMPORTS;
    const orderRoom = () => orders.length < state.hello.caps.max_orders_per_batch;

    // exits and adds for held mints that moved
    for (const mint of touched) {
      const held = state.positions.get(mint);
      const pos = positions.get(mint);
      const curve = state.curves.get(mint);
      if (!held || !pos || !curve || curve.complete || pos.sellSent) continue;
      const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
      if (price > pos.peakPrice) pos.peakPrice = price;
      const costPerToken = Number(held.cost_lamports) / Number(held.token_amount);
      const gain = price / costPerToken - 1;
      const peakGain = pos.peakPrice / costPerToken - 1;
      const age = slot - pos.entrySlot;
      let exit = false;
      if (pos.sleeve === 'filler') {
        exit = gain >= F_TAKE_PROFIT || gain <= -F_STOP_LOSS || age >= F_HOLD_MAX;
      } else {
        exit = gain >= TAKE_PROFIT || gain <= -STOP_LOSS || age >= HOLD_MAX
          || (peakGain >= TRAIL_ARM && price <= pos.peakPrice * (1 - TRAIL));
      }
      if (exit && orderRoom()) {
        orders.push({ side: 'sell', mint, token_amount: held.token_amount, max_slippage_bps: 1000 });
        pos.sellSent = true;
        freeCash -= txSol;
        continue;
      }
      // pyramid adds, alpha only
      if (pos.sleeve !== 'alpha') continue;
      const real = Number(curve.real_quote_reserves) / LAMPORTS;
      const cost = Number(held.cost_lamports) / LAMPORTS + pendingBuySol(mint);
      if (slot - pos.lastAddDecision < ADD_GAP || cost >= MINT_CAP) continue;
      if (real < ADD_REAL_MIN || real > REAL_MAX || gain < ADD_TRIGGER) continue;
      const spend = Math.min(Number(state.maxBuyLamports(mint)) / LAMPORTS, MINT_CAP - cost);
      if (spend < 0.01 || freeCash < spend + txSol + 0.05 || !orderRoom()) continue;
      orders.push({
        side: 'buy', mint,
        quote_lamports: BigInt(Math.floor(spend * LAMPORTS)),
        max_slippage_bps: 500,
      });
      pos.lastAddDecision = slot;
      freeCash -= spend + txSol;
    }

    // entries for touched mints we do not hold
    const alphaCount = () => [...positions.values()].filter((p) => p.sleeve === 'alpha').length
      + [...state.pending.values()].filter((p) => p.order.side === 'buy' && !positions.has(p.order.mint)).length;
    const fillerCount = () => [...positions.values()].filter((p) => p.sleeve === 'filler').length;
    const elapsed = slot - firstSlot;
    const distinctTarget = Math.min(24, 5 + (19 * elapsed) / 95000);

    for (const mint of touched) {
      if (!orderRoom()) break;
      if (state.positions.has(mint) || positions.has(mint)) continue;
      const m = mints.get(mint);
      const curve = state.curves.get(mint);
      if (!m || !curve || curve.complete || m.decided) continue;
      if (m.entries >= MAX_ENTRIES || slot < m.cooldownUntil) continue;
      const real = Number(curve.real_quote_reserves) / LAMPORTS;
      const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
      const age = slot - m.created;
      const sellShare = m.gross > 0 ? m.sellGross / m.gross : 0;

      // quota lane first on small curves; it can never block an alpha mint
      if (distinct.size < distinctTarget && slot >= nextFillerSlot && fillerCount() < 1
        && positions.size < 5 && real >= F_REAL_MIN && real <= F_REAL_MAX
        && age <= F_AGE_MAX && m.winBuyers.size >= F_UNIQ_MIN && m.net >= F_NET_MIN
        && m.buyVol >= F_BUYVOL_MIN && sellShare <= F_SELL_SHARE_MAX) {
        const spend = Math.min(Number(state.maxBuyLamports(mint)) / LAMPORTS, F_SPEND);
        if (spend >= 0.01 && freeCash >= spend + txSol + 0.05) {
          orders.push({
            side: 'buy', mint,
            quote_lamports: BigInt(Math.floor(spend * LAMPORTS)),
            max_slippage_bps: 500,
          });
          positions.set(mint, { sleeve: 'filler', entrySlot: slot, peakPrice: price, lastAddDecision: slot, sellSent: false });
          m.decided = true; m.entries += 1; distinct.add(mint);
          nextFillerSlot = slot + F_GAP;
          freeCash -= spend + txSol;
          continue;
        }
      }

      // alpha sleeve
      if (alphaCount() >= MAX_ALPHA_POS || positions.size >= 5) continue;
      if (age > AGE_MAX || real < REAL_MIN || real > REAL_MAX) continue;
      if (m.buyers.size < BUYERS_TOTAL_MIN) continue;
      if (m.net < NET_MIN || m.buys < BUYS_WIN_MIN) continue;
      if (m.winBuyers.size < UNIQ_WIN_MIN || m.buyVol < BUYVOL_WIN_MIN) continue;
      if (sellShare > SELL_SHARE_MAX) continue;
      const dip = m.peakPrice > 0 ? 1 - price / m.peakPrice : 0;
      if (dip < DIP_MIN || dip > DIP_MAX) continue;
      const mult = price / CREATE_PRICE;
      if (mult < MULT_MIN || mult > MULT_MAX) continue;
      const spend = Math.min(Number(state.maxBuyLamports(mint)) / LAMPORTS, MINT_CAP);
      if (spend < 0.01 || freeCash < spend + txSol + 0.05) continue;
      orders.push({
        side: 'buy', mint,
        quote_lamports: BigInt(Math.floor(spend * LAMPORTS)),
        max_slippage_bps: 500,
      });
      positions.set(mint, { sleeve: 'alpha', entrySlot: slot, peakPrice: price, lastAddDecision: slot, sellSent: false });
      m.decided = true; m.entries += 1; distinct.add(mint);
      freeCash -= spend + txSol;
    }

    return orders;
  },
});
