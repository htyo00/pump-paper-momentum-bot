// Momentum-continuation paper bot for agent-fun/replay/v2 (pump.fun bonding curves).
//
// Idea, from the dev window: a coin that has already pulled real SOL into its curve with several
// distinct buyers and little selling tends to keep rising for the next stretch of trades, while
// most launches die quietly. Fees are brutal (about 125 bps of curve fee each side plus a fixed
// tx fee per order), so the bot only enters where the expected move dwarfs the round-trip cost,
// sizes each buy at the harness cap (1% of real reserve per reply), adds while the coin keeps
// qualifying, and churns: five position slots, fast take-profit / stop-loss / trailing exits, so
// capital recycles into fresh launches instead of sitting in dead coins. Guardrails need round
// trips of at least 0.01 SOL on at least 20 coins, which the churn supplies.
//
// Deterministic: no clock, no randomness, no I/O beyond the hello/batch/orders protocol.

import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// Entry filters.
const MIN_RESERVE = 1.0 * SOL; // real SOL in curve before entry
const MAX_RESERVE = 5 * SOL; // later than this the easy move is gone
const MAX_AGE_SLOTS = 600; // entry only while the launch is young
const MIN_BUYERS = 8; // distinct non-creator buyers seen
const MAX_SELL_RATIO = 0.1; // sold / bought lamports so far
const FLOW_WINDOW = 150; // slots of recent net flow
const MIN_FLOW = 0.7 * SOL; // net buy lamports inside the window
const MAX_RUNUP = 2.0; // price vs create price

// Sizing.
const MAX_BUY = 0.03 * SOL; // per order (still capped by the harness at 1% of reserve)
const MAX_COST = 0.06 * SOL; // per coin, all adds included
const MAX_ADDS = 4;
const ADD_DELAY_SLOTS = 30;
const MIN_BUY = 0.01 * SOL; // guardrail round-trip floor; smaller buys waste tx fees

// Exits (fractions of cost).
const TP = 0.25;
const SL = -0.12;
const TRAIL_ARM = 0.35;
const TRAIL_DROP = 0.18;
const MAX_HOLD_SLOTS = 250;
const STALE_SLOTS = 250;

const BUY_SLIPPAGE_BPS = 1500;
const SELL_SLIPPAGE_BPS = 3000;
const CURVE_FEE = 0.0125; // approx protocol+creator fee on exit value

interface Coin {
  createdSlot: number;
  creator: string;
  createPrice: number;
  buyers: Set<string>;
  buyVol: number;
  sellVol: number;
  devSold: boolean;
  lastTradeSlot: number;
  flow: { slot: number; amt: number }[];
  // position tracking
  buysSent: number;
  lastBuySlot: number;
  entrySlot: number;
  peakValue: number;
  exited: boolean;
}

const coins = new Map<string, Coin>();
let startSlot = -1;
let entriesMade = 0;

function price(vq: bigint, vt: bigint): number {
  return vt === 0n ? 0 : Number(vq) / Number(vt);
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    if (startSlot < 0) startSlot = slot;
    // Guardrail pacing: the final window is 6 hours and needs round trips on 20+ coins.
    // Strict filters first; if entries lag the pace, loosen step by step.
    const elapsed = slot - startSlot;
    const loosen = elapsed > 40000 && entriesMade < 16 ? 2 : elapsed > 20000 && entriesMade < 8 ? 1 : 0;
    const minReserve = loosen === 2 ? 0.5 * SOL : MIN_RESERVE;
    const maxReserve = loosen === 2 ? 10 * SOL : MAX_RESERVE;
    const minBuyers = loosen === 2 ? 3 : loosen === 1 ? 5 : MIN_BUYERS;
    const maxSellRatio = loosen === 2 ? 0.3 : loosen === 1 ? 0.2 : MAX_SELL_RATIO;
    const minFlow = loosen === 2 ? 0.2 * SOL : loosen === 1 ? 0.4 * SOL : MIN_FLOW;
    const maxRunup = loosen === 2 ? 3.0 : MAX_RUNUP;
    const orders: OrderInput[] = [];
    const touched = new Set<string>();

    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        coins.set(e.mint, {
          createdSlot: e.slot,
          creator: e.creator,
          createPrice: price(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)),
          buyers: new Set(),
          buyVol: 0,
          sellVol: 0,
          devSold: false,
          lastTradeSlot: e.slot,
          flow: [],
          buysSent: 0,
          lastBuySlot: -1e9,
          entrySlot: -1,
          peakValue: 0,
          exited: false,
        });
      } else if (e.event === 'TradeEvent') {
        const c = coins.get(e.mint);
        if (!c) continue;
        const amt = Number(BigInt(e.quote_amount));
        c.lastTradeSlot = e.slot;
        c.flow.push({ slot: e.slot, amt: e.is_buy ? amt : -amt });
        if (e.is_buy) {
          c.buyVol += amt;
          if (e.user !== c.creator) c.buyers.add(e.user);
        } else {
          c.sellVol += amt;
          if (e.user === c.creator) c.devSold = true;
        }
        touched.add(e.mint);
      }
    }

    const pendingMints = new Set<string>();
    for (const p of state.pending.values()) pendingMints.add(p.order.mint);
    let slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
    let free = state.freeCashLamports();
    const tx = state.txFeeLamports();

    // Exits first: free the slots.
    for (const [mint, pos] of state.positions) {
      const c = coins.get(mint);
      const curve = state.curves.get(mint);
      if (!c || !curve || curve.complete || pendingMints.has(mint)) continue;
      const value = Number(pos.token_amount) * price(curve.virtual_quote_reserves, curve.virtual_token_reserves) * (1 - CURVE_FEE);
      const cost = Number(pos.cost_lamports);
      if (value > c.peakValue) c.peakValue = value;
      const pnl = cost > 0 ? value / cost - 1 : 0;
      const held = c.entrySlot >= 0 ? slot - c.entrySlot : 0;
      const trailHit = c.peakValue > cost * (1 + TRAIL_ARM) && value < c.peakValue * (1 - TRAIL_DROP);
      if (
        pnl >= TP || pnl <= SL || trailHit || held >= MAX_HOLD_SLOTS ||
        slot - c.lastTradeSlot >= STALE_SLOTS || c.devSold
      ) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
        c.exited = true;
        slotsFree += 1;
      }
      if (orders.length >= state.hello.caps.max_orders_per_batch) return orders;
    }

    // Entries and adds, only on coins that traded this batch.
    for (const mint of touched) {
      if (orders.length >= state.hello.caps.max_orders_per_batch) break;
      const c = coins.get(mint)!;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete || c.exited || pendingMints.has(mint)) continue;
      const reserve = Number(curve.real_quote_reserves);
      const held = state.positions.get(mint);
      const isAdd = held !== undefined;
      if (!isAdd && slotsFree <= 0) continue;
      if (isAdd && (c.buysSent > MAX_ADDS || slot - c.lastBuySlot < ADD_DELAY_SLOTS)) continue;
      if (slot - c.createdSlot > MAX_AGE_SLOTS) continue;
      if (reserve < minReserve || reserve > maxReserve) continue;
      if (c.buyers.size < minBuyers || c.devSold) continue;
      if (c.buyVol <= 0 || c.sellVol / c.buyVol > maxSellRatio) continue;
      const p = price(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (c.createPrice > 0 && p / c.createPrice > maxRunup) continue;
      while (c.flow.length && c.flow[0].slot < slot - FLOW_WINDOW) c.flow.shift();
      let flow = 0;
      for (const f of c.flow) flow += f.amt;
      if (flow < minFlow) continue;
      const cap = Number(state.maxBuyLamports(mint));
      const costSoFar = held ? Number(held.cost_lamports) : 0;
      const amount = Math.min(cap, MAX_BUY, MAX_COST - costSoFar);
      if (amount < MIN_BUY) continue;
      const amtBig = BigInt(Math.floor(amount));
      if (free < amtBig + tx) continue;
      orders.push({ side: 'buy', mint, quote_lamports: amtBig, max_slippage_bps: BUY_SLIPPAGE_BPS });
      free -= amtBig + tx;
      c.buysSent += 1;
      c.lastBuySlot = slot;
      if (!isAdd) {
        c.entrySlot = slot;
        entriesMade += 1;
        c.peakValue = 0;
        slotsFree -= 1;
      }
    }
    return orders;
  },
});

// Tuned on the dev window with grade-local; strict filters first, guardrail pacing loosens later.
