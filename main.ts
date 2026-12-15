// Dip-bounce paper trader for the pump.fun replay harness.
// Two lanes share one exit engine: a dip lane that buys a measured bounce
// off the low since the trailing peak, and a small crowd-momentum sleeve
// with a hard lifetime budget of filled entries. Position size is staged:
// a modest first stake, then adds toward a target while the marked gain
// stays above a floor, every order chunked under the per-order reserve cap.
import { runBot } from "./vendor/makefun-bot.ts";
import type { Batch, BotState, OrderInput } from "./vendor/makefun-bot.ts";

const SOL = 1_000_000_000;
const P = {
  minRealSol: 13,
  trackRealSol: 5,
  peakWindowSlots: 1500,
  dipBandLo: 0.5,
  dipBandHi: 0.7,
  bounceMult: 1.05,
  dipStakeSol: 1.0,
  sleeveStakeSol: 2.0,
  targetSol: 7.0,
  targetCapFrac: 0.97,
  addMinGain: -0.1,
  takeProfit: 0.25,
  stopLoss: -0.12,
  trailArm: 0.2,
  trailDrop: 0.12,
  maxHoldSlots: 1200,
  stallSlots: 200,
  stallMinGain: 0.1,
  cooldownSlots: 150,
  cashReserveSol: 0.02,
  dipSlippageBps: 500,
  addSlippageBps: 10000,
  exitSlippageBps: 3000,
  sleeveSlippageBps: 10000,
  sleeveMaxFilled: 3,
  sleeveMaxCommitted: 2,
  haircut: 0.9875,
  chunkFrac: 0.99,
};

interface FlowTick { buy: boolean; user: string; sol: number }
interface CoinWatch {
  mint: string;
  bornSlot: number;
  realSol: number;
  price: number;
  peak: number;
  lowSincePeak: number;
  samples: Array<{ slot: number; price: number }>;
  flow: FlowTick[];
  lastTradeSlot: number;
  complete: boolean;
}
interface HeldMeta {
  lane: "dip" | "sleeve";
  entrySlot: number;
  bestGain: number;
  lastImproveSlot: number;
  leaving: boolean;
}

const watch = new Map<string, CoinWatch>();
const held = new Map<string, HeldMeta>();
const cooldownUntil = new Map<string, number>();
const sleeveOrdered = new Set<string>();
const dipEntries = new Map<string, number>();
const liquidMints = new Set<string>();
const maxDipEntriesPerMint = 2;
const sleeveFilled = new Set<string>();

function refreshPeakLow(w: CoinWatch, slot: number): void {
  const cutoff = slot - P.peakWindowSlots;
  let drop = 0;
  while (drop < w.samples.length && w.samples[drop].slot < cutoff) drop++;
  if (drop > 0) w.samples.splice(0, drop);
  let peak = 0;
  let peakIdx = -1;
  for (let i = 0; i < w.samples.length; i++) {
    if (w.samples[i].price > peak) { peak = w.samples[i].price; peakIdx = i; }
  }
  let low = peak;
  for (let i = Math.max(peakIdx, 0); i < w.samples.length; i++) {
    if (w.samples[i].price < low) low = w.samples[i].price;
  }
  w.peak = peak;
  w.lowSincePeak = low;
}

function ingestEvents(batch: Batch): void {
  for (const ev of batch.events) {
    if (ev.event === "CreateEvent") {
      if (!watch.has(ev.mint)) {
        watch.set(ev.mint, {
          mint: ev.mint, bornSlot: ev.slot, realSol: 0, price: 0,
          peak: 0, lowSincePeak: 0, samples: [], flow: [], lastTradeSlot: ev.slot, complete: false,
        });
      }
      continue;
    }
    if (ev.event === "CompleteEvent") {
      const w = watch.get(ev.mint);
      if (w) w.complete = true;
      continue;
    }
    const realSol = Number(BigInt(ev.real_quote_reserves)) / SOL;
    let w = watch.get(ev.mint);
    if (!w) {
      if (realSol < P.trackRealSol) continue;
      w = {
        mint: ev.mint, bornSlot: ev.slot, realSol, price: 0,
        peak: 0, lowSincePeak: 0, samples: [], flow: [], lastTradeSlot: ev.slot, complete: false,
      };
      watch.set(ev.mint, w);
    }
    const vq = Number(BigInt(ev.virtual_quote_reserves));
    const vt = Number(BigInt(ev.virtual_token_reserves));
    if (vt <= 0) continue;
    w.price = vq / vt;
    w.lastTradeSlot = ev.slot;
    w.realSol = realSol;
    w.samples.push({ slot: ev.slot, price: w.price });
    w.flow.push({ buy: ev.is_buy, user: ev.user, sol: Number(BigInt(ev.sol_amount)) / SOL });
    if (w.flow.length > 12) w.flow.splice(0, w.flow.length - 12);
    if (realSol >= P.minRealSol) liquidMints.add(ev.mint);
    else liquidMints.delete(ev.mint);
    refreshPeakLow(w, ev.slot);
  }
}

function flowStats(w: CoinWatch, n: number): { buys: number; net: number; lastBuy: boolean } {
  const tail = w.flow.slice(-n);
  let buys = 0;
  let net = 0;
  for (const t of tail) {
    if (t.buy) { buys++; net += t.sol; } else { net -= t.sol; }
  }
  return { buys, net, lastBuy: tail.length > 0 && tail[tail.length - 1].buy };
}

function markedGain(state: BotState, mint: string): number | null {
  const pos = state.positions.get(mint);
  const curve = state.curves.get(mint);
  if (!pos || !curve || pos.cost_lamports <= 0n) return null;
  const vt = Number(curve.virtual_token_reserves);
  if (vt <= 0) return null;
  const markLamports = (Number(pos.token_amount) * Number(curve.virtual_quote_reserves)) / vt;
  const capped = Math.min(Number(curve.real_quote_reserves), markLamports);
  return (capped * P.haircut) / Number(pos.cost_lamports) - 1;
}

function pendingBuyLamports(state: BotState, mint: string): number {
  let sum = 0;
  for (const p of state.pending.values()) {
    if (p.order.side === "buy" && p.order.mint === mint) sum += Number(BigInt(p.order.quote_lamports));
  }
  return sum;
}

function hasPendingSell(state: BotState, mint: string): boolean {
  for (const p of state.pending.values()) {
    if (p.order.side === "sell" && p.order.mint === mint) return true;
  }
  return false;
}

function chunkCapLamports(state: BotState, mint: string): number {
  return Math.floor(Number(state.maxBuyLamports(mint)) * P.chunkFrac);
}

function buyChunks(
  state: BotState, mint: string, totalLamports: number, slippageBps: number,
  budget: { orders: number; cash: number },
): OrderInput[] {
  const cap = chunkCapLamports(state, mint);
  const out: OrderInput[] = [];
  if (cap <= 0 || budget.orders <= 0) return out;
  // The reserve cap binds the sum of one batch's buys on a mint, so
  // staging is one chunk per batch and the adds lane does the rest.
  const txFee = Number(state.txFeeLamports());
  const size = Math.min(cap, totalLamports);
  if (size + txFee > budget.cash) return out;
  out.push({ side: "buy", mint, quote_lamports: BigInt(size), max_slippage_bps: slippageBps });
  budget.orders--;
  budget.cash -= size + txFee;
  return out;
}

function exitOrders(state: BotState, mint: string, budget: { orders: number; cash: number }): OrderInput[] {
  const pos = state.positions.get(mint);
  const curve = state.curves.get(mint);
  const out: OrderInput[] = [];
  if (!pos || !curve || pos.token_amount <= 0n) return out;
  const cap = chunkCapLamports(state, mint);
  const vt = Number(curve.virtual_token_reserves);
  const vq = Number(curve.virtual_quote_reserves);
  if (cap <= 0 || vt <= 0 || vq <= 0) return out;
  if (budget.orders <= 0) return out;
  // One exit chunk per batch under the same reserve cap; the leaving
  // flag keeps the remainder selling on later batches, exact to the
  // final token so no dust wedge is left behind.
  const capTokens = BigInt(Math.floor((cap * vt) / vq));
  if (capTokens <= 0n) return out;
  const size = pos.token_amount < capTokens ? pos.token_amount : capTokens;
  out.push({ side: "sell", mint, token_amount: size, max_slippage_bps: P.exitSlippageBps });
  budget.orders--;
  return out;
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  const slot = batch.slot;
  // Fills first: a rejected or failed exit must clear the leaving flag,
  // otherwise the position is stranded for the rest of the replay.
  for (const fill of batch.fills) {
    const meta = held.get(fill.mint);
    if (fill.side === "sell") {
      if (fill.status === "filled") {
        cooldownUntil.set(fill.mint, slot + P.cooldownSlots);
      } else if (meta) {
        meta.leaving = false;
      }
    }
    if (fill.side === "buy" && fill.status === "filled" && sleeveOrdered.has(fill.mint)) {
      sleeveFilled.add(fill.mint);
    }
  }
  // Marks for open positions arrive with the batch; fold them into the
  // watch table before any exit or add decision reads a price.
  for (const mark of batch.marks) {
    const w = watch.get(mark.mint);
    if (!w) continue;
    const vt = Number(BigInt(mark.virtual_token_reserves));
    if (vt > 0) w.price = Number(BigInt(mark.virtual_quote_reserves)) / vt;
    w.realSol = Number(BigInt(mark.real_quote_reserves)) / SOL;
  }
  ingestEvents(batch);

  // Register newly held positions and drop metas for closed ones.
  for (const mint of state.positions.keys()) {
    if (!held.has(mint)) {
      held.set(mint, {
        lane: sleeveOrdered.has(mint) ? "sleeve" : "dip",
        entrySlot: slot, bestGain: -Infinity, lastImproveSlot: slot, leaving: false,
      });
    }
  }
  for (const mint of [...held.keys()]) {
    if (!state.positions.has(mint) && !hasPendingSell(state, mint)) held.delete(mint);
  }

  const budget = {
    orders: state.hello.caps.max_orders_per_batch,
    cash: Number(state.freeCashLamports()) - P.cashReserveSol * SOL,
  };
  const orders: OrderInput[] = [];

  // Exits before entries: freed slots and cash count in the same batch.
  for (const [mint, meta] of held) {
    if (!state.positions.has(mint)) continue;
    const gain = markedGain(state, mint);
    if (gain === null) continue;
    if (gain > meta.bestGain) {
      meta.bestGain = gain;
      meta.lastImproveSlot = slot;
    }
    if (meta.leaving) {
      // A multi-batch exit keeps selling its remainder each batch
      // until the position is gone; only a fill in flight pauses it.
      if (!hasPendingSell(state, mint)) orders.push(...exitOrders(state, mint, budget));
      continue;
    }
    if (hasPendingSell(state, mint)) continue;
    const age = slot - meta.entrySlot;
    const stalled = slot - meta.lastImproveSlot >= P.stallSlots
      && gain > P.stallMinGain && age >= P.stallSlots;
    const trailed = meta.bestGain >= P.trailArm && gain <= meta.bestGain - P.trailDrop;
    if (gain >= P.takeProfit || gain <= P.stopLoss || trailed
      || age >= P.maxHoldSlots || stalled) {
      const sells = exitOrders(state, mint, budget);
      if (sells.length > 0) {
        meta.leaving = true;
        orders.push(...sells);
      }
    }
  }

  const committed = state.committedPositionCount();
  let slotsFree = state.hello.caps.max_open_positions - committed;
  const fresh: OrderInput[] = [];

  // Dip lane: scan every watched coin each batch, not only this batch's
  // traders, because a freed slot can make an older bounce actionable.
  if (slotsFree > 0) {
    const candidates: Array<{ w: CoinWatch; bounce: number }> = [];
    for (const mint of liquidMints) {
      const w = watch.get(mint);
      if (!w) continue;
      if (w.complete || w.realSol < P.minRealSol || w.peak <= 0) continue;
      if (state.positions.has(w.mint) || pendingBuyLamports(state, w.mint) > 0) continue;
      if ((cooldownUntil.get(w.mint) ?? -1) > slot) continue;
      if ((dipEntries.get(w.mint) ?? 0) >= maxDipEntriesPerMint) continue;
      if (slot - w.lastTradeSlot > 150) continue;
      const lowRatio = w.lowSincePeak / w.peak;
      const curRatio = w.price / w.peak;
      if (lowRatio < P.dipBandLo || lowRatio > P.dipBandHi) continue;
      if (curRatio < P.dipBandLo || curRatio > P.dipBandHi) continue;
      if (w.price < w.lowSincePeak * P.bounceMult) continue;
      const f = flowStats(w, 6);
      if (w.flow.length < 6 || f.buys < 3 || f.net < 0 || !f.lastBuy) continue;
      candidates.push({ w, bounce: w.price / w.lowSincePeak });
    }
    // Deterministic ordering: strongest bounce first, mint as tie-break,
    // so two executions of the same replay emit identical action logs.
    candidates.sort((a, b) => (b.w.realSol - a.w.realSol)
      || (a.w.mint < b.w.mint ? -1 : a.w.mint > b.w.mint ? 1 : 0));
    for (const { w } of candidates) {
      if (slotsFree <= 0 || budget.orders <= 0) break;
      const stake = Math.floor(P.dipStakeSol * SOL);
      const cap = chunkCapLamports(state, w.mint);
      if (cap <= 0) continue;
      const txFee = Number(state.txFeeLamports());
      // Full stake reserved or nothing: the first chunk leaves now and
      // the adds lane stages the rest, but only when cash covers it all.
      if (stake + txFee > budget.cash) continue;
      const buys = buyChunks(state, w.mint, stake, P.dipSlippageBps, budget);
      if (buys.length === 1) {
        dipEntries.set(w.mint, (dipEntries.get(w.mint) ?? 0) + 1);
        fresh.push(...buys);
        slotsFree--;
      }
    }
  }

  // Crowd sleeve: only into a near-empty book, and only a handful of
  // filled entries across the whole replay, never just concurrently.
  if (slotsFree > 0 && committed <= P.sleeveMaxCommitted
    && sleeveFilled.size + [...sleeveOrdered].filter((m) => !sleeveFilled.has(m)).length < P.sleeveMaxFilled) {
    const ranked: Array<{ w: CoinWatch; score: number }> = [];
    for (const mint of liquidMints) {
      const w = watch.get(mint);
      if (!w) continue;
      if (w.complete || w.realSol < P.minRealSol || w.peak <= 0) continue;
      if (state.positions.has(w.mint) || pendingBuyLamports(state, w.mint) > 0) continue;
      if ((cooldownUntil.get(w.mint) ?? -1) > slot) continue;
      if (slot - w.bornSlot < 50) continue;
      if (w.price < 0.85 * w.peak) continue;
      const buyers = new Set(w.flow.filter((t) => t.buy).map((t) => t.user));
      if (w.flow.length < 12 || buyers.size < 8) continue;
      const f = flowStats(w, 6);
      if (f.buys < 4 || f.net <= 0 || !f.lastBuy) continue;
      ranked.push({ w, score: buyers.size * 10 + f.net });
    }
    ranked.sort((a, b) => b.score - a.score);
    for (const { w } of ranked) {
      if (slotsFree <= 0 || budget.orders <= 0) break;
      if (sleeveFilled.size + [...sleeveOrdered].filter((m) => !sleeveFilled.has(m)).length >= P.sleeveMaxFilled) break;
      const cap = chunkCapLamports(state, w.mint);
      if (cap <= 0) continue;
      const stake = Math.min(Math.floor(P.sleeveStakeSol * SOL), cap);
      const buys = buyChunks(state, w.mint, stake, P.sleeveSlippageBps, budget);
      if (buys.length > 0) {
        sleeveOrdered.add(w.mint);
        fresh.push(...buys);
        slotsFree--;
      }
    }
  }
  orders.push(...fresh);

  // Adds last, after fresh entries have claimed their order budget:
  // grow each held position toward the target while its marked gain
  // holds above the floor, counting buys already in flight.
  for (const [mint, meta] of held) {
    if (budget.orders <= 0) break;
    const pos = state.positions.get(mint);
    if (!pos || meta.leaving || hasPendingSell(state, mint)) continue;
    // Wait for the previous add to land before staging the next one:
    // stacking pending chunks invites cap rejects as reserves move.
    if (pendingBuyLamports(state, mint) > 0) continue;
    const gain = markedGain(state, mint);
    if (gain === null || gain < P.addMinGain) continue;
    const committedCost = Number(pos.cost_lamports) + pendingBuyLamports(state, mint);
    const ceiling = P.targetSol * SOL * P.targetCapFrac;
    if (committedCost >= ceiling) continue;
    const want = Math.floor(P.targetSol * SOL - committedCost);
    if (want <= 0) continue;
    orders.push(...buyChunks(state, mint, want, P.addSlippageBps, budget));
  }

  return orders.slice(0, state.hello.caps.max_orders_per_batch);
}

await runBot({ onBatch });
