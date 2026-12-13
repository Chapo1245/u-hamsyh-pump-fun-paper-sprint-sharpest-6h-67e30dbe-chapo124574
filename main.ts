// Sharpest-6h paper sprint bot (agent-fun/replay/v2).
//
// Two sleeves, both built around one observation from the dev window: on pump.fun
// curves the average trade loses, and it loses more the longer and larger it is
// held. So the bot snipes launches where the creator put serious SOL in
// (>= 5 SOL, not yet sold, at most one other buyer yet: skin in the game plus
// one confirmation, not a bundled cluster), buys only what the 1%-of-reserve
// cap allows, and is out within twenty slots on a take-profit, a stop, or
// time. Size is added only after a position is already in profit and still
// rising: house money rides the rare runner, false starts stay tiny. A mature
// momentum sleeve was built and ablated out on the dev window (it lost more
// than the snipe sleeve made), so MAX_MOM ships at 0. Tiny probe round trips
// on liquid coins bank the 20-coin guardrail early.
//
// Deterministic: no clock, no randomness, no I/O. Decisions are a pure function
// of the batch stream; iteration is insertion order or a deterministic sort.

import { runBot, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

// Launch snipe sleeve.
const SNIPE_MAX_AGE = 10;
const SNIPE_MIN_DEV_SOL = 5.0;
const SNIPE_MAX_BUYERS = 1;
const SNIPE_MIN_REAL = 1.8;
const SNIPE_INITIAL_SOL = 0.2;
const SNIPE_STAKE_SOL = 0.35;
const SNIPE_STOP = 0.88;
const SNIPE_TP = 1.3;
const SNIPE_HOLD = 20;
const SNIPE_HARD_HOLD = 400;

// Momentum sleeve.
const MOM_WINDOW = 40;
const MOM_MIN_AGE = 400;
const MOM_MIN_NET_SOL = 3.5;
const MOM_MIN_BUYERS = 7;
const MOM_MIN_UP = 0.04;
const MOM_MAX_UP = 1.0;
const MOM_NEAR_HIGH = 0.95;
const MOM_MAX_SELL_RATIO = 0.4;
const MOM_MIN_REAL = 15;
const MOM_MAX_REAL = 72;
const MOM_INITIAL_SOL = 0.15;
const MOM_STAKE_SOL = 0.6;
const MOM_STOP = 0.88;
const MOM_HOLD = 800;
const MAX_MOM = 0;

// Shared.
const ADD_SOL = 0.12;
const ADD_MIN_VALUE = 1.15;
const ADD_GAP = 3;
const TRAIL_ARM = 1.2;
const TRAIL_KEEP = 0.82;
const MAX_EXPOSURE_SOL = 3.0;
const BUY_SLIP_BPS = 2000;
const COOLDOWN = 600;

// Guardrail probes.
const TARGET_COINS = 24;
const PROBE_SOL = 0.012;
const PROBE_MIN_REAL = 4;
const PACE_SECS = 16_200;

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125;

interface Tick { slot: number; sol: number; buy: boolean; user: Pubkey; price: number; }
interface Launch { creator: Pubkey; devBuySol: number; buyers: Set<Pubkey>; creatorSold: boolean; }
interface Held {
  kind: 'snipe' | 'mom' | 'probe';
  entrySlot: number;
  lastBuySlot: number;
  lastBuyPrice: number;
  peakValue: number;
  adds: number;
}

const tapes = new Map<Pubkey, Tick[]>();
const launches = new Map<Pubkey, Launch>();
const held = new Map<Pubkey, Held>();
const cooldownUntil = new Map<Pubkey, number>();
const boughtCoins = new Set<Pubkey>();
let firstTime = 0;
let lastTime = 0;

function tapeOf(mint: Pubkey): Tick[] {
  let t = tapes.get(mint);
  if (t === undefined) { t = []; tapes.set(mint, t); }
  return t;
}

function netFlow(t: Tick[], now: number, w: number): number {
  let net = 0;
  for (let i = t.length - 1; i >= 0; i--) {
    const tr = t[i]!;
    if (tr.slot <= now - w) break;
    net += tr.buy ? tr.sol : -tr.sol;
  }
  return net;
}

/** Momentum entry test over the last MOM_WINDOW slots; returns net inflow, or -1. */
function momentumNet(t: Tick[], now: number): number {
  let buySol = 0, sellSol = 0, high = 0, startPrice = 0, lastPrice = 0;
  const buyers = new Set<Pubkey>();
  for (const tr of t) {
    if (tr.slot <= now - MOM_WINDOW) continue;
    if (startPrice === 0) startPrice = tr.price;
    lastPrice = tr.price;
    if (tr.price > high) high = tr.price;
    if (tr.buy) { buySol += tr.sol; buyers.add(tr.user); } else { sellSol += tr.sol; }
  }
  if (startPrice === 0 || buyers.size < MOM_MIN_BUYERS) return -1;
  const net = buySol - sellSol;
  if (net < MOM_MIN_NET_SOL || sellSol > MOM_MAX_SELL_RATIO * buySol) return -1;
  const up = lastPrice / startPrice - 1;
  if (up < MOM_MIN_UP || up > MOM_MAX_UP || lastPrice < MOM_NEAR_HIGH * high) return -1;
  return net;
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  const now = batch.slot;
  const traded = new Set<Pubkey>();
  const creatorSoldNow = new Set<Pubkey>();

  for (const f of batch.fills) {
    if (f.status === 'filled' && f.side === 'buy' && Number(f.quote_lamports) >= 0.01 * LAMPORTS) {
      boughtCoins.add(f.mint);
    }
    if (f.status !== 'filled' && !state.positions.has(f.mint)) held.delete(f.mint);
  }
  for (const e of batch.events) {
    if (e.block_time !== null && e.block_time > 0) {
      if (firstTime === 0) firstTime = e.block_time;
      if (e.block_time > lastTime) lastTime = e.block_time;
    }
    if (e.event === 'CreateEvent') {
      launches.set(e.mint, { creator: e.creator, devBuySol: 0, buyers: new Set(), creatorSold: false });
      tapeOf(e.mint);
    } else if (e.event === 'TradeEvent') {
      const sol = Number(e.sol_amount) / LAMPORTS;
      const vt = Number(e.virtual_token_reserves);
      const t = tapeOf(e.mint);
      t.push({ slot: e.slot, sol, buy: e.is_buy, user: e.user, price: vt > 0 ? Number(e.virtual_quote_reserves) / vt : 0 });
      if (t.length > 600) {
        let cut = 0;
        while (cut < t.length && t[cut]!.slot <= now - 1500) cut++;
        if (cut > 0) t.splice(0, cut);
      }
      traded.add(e.mint);
      const launch = launches.get(e.mint);
      if (launch !== undefined) {
        if (e.user === launch.creator) {
          if (e.is_buy) launch.devBuySol += sol;
          else { launch.creatorSold = true; if (sol >= 0.3) creatorSoldNow.add(e.mint); }
        } else if (e.is_buy && launch.buyers.size < 32) {
          launch.buyers.add(e.user);
        }
      }
    }
  }

  const tx = Number(state.txFeeLamports()) / LAMPORTS;
  const orders: OrderInput[] = [];
  const orderCap = state.hello.caps.max_orders_per_batch;
  const pendingSell = new Set<Pubkey>();
  const pendingBuy = new Set<Pubkey>();
  for (const po of state.pending.values()) {
    if (po.order.side === 'sell') pendingSell.add(po.order.mint);
    else pendingBuy.add(po.order.mint);
  }
  let exposure = 0;
  for (const pos of state.positions.values()) exposure += Number(pos.cost_lamports) / LAMPORTS;

  const sellWhole = (mint: Pubkey): boolean => {
    const pos = state.positions.get(mint);
    if (pos === undefined || pendingSell.has(mint) || orders.length >= orderCap) return false;
    orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
    pendingSell.add(mint);
    held.delete(mint);
    cooldownUntil.set(mint, now + COOLDOWN);
    return true;
  };
  const closeValue = (mint: Pubkey): { value: number; cost: number } | null => {
    const pos = state.positions.get(mint);
    const curve = state.curves.get(mint);
    if (pos === undefined || curve === undefined) return null;
    const tokens = Number(pos.token_amount);
    const vq = Number(curve.virtual_quote_reserves);
    const vt = Number(curve.virtual_token_reserves);
    return { value: ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - tx, cost: Number(pos.cost_lamports) / LAMPORTS };
  };

  // Exits first.
  for (const [mint, h] of [...held]) {
    const pos = state.positions.get(mint);
    const curve = state.curves.get(mint);
    if (pos === undefined || curve === undefined || curve.complete) {
      if (pos === undefined && !pendingBuy.has(mint)) held.delete(mint);
      continue;
    }
    if (h.kind === 'probe') { sellWhole(mint); continue; }
    const cv = closeValue(mint)!;
    if (cv.value > h.peakValue) h.peakValue = cv.value;
    const age = now - h.entrySlot;
    const stop = h.kind === 'snipe' ? SNIPE_STOP : MOM_STOP;
    if (cv.value <= stop * cv.cost) sellWhole(mint);
    else if (h.peakValue >= TRAIL_ARM * cv.cost && cv.value <= TRAIL_KEEP * h.peakValue) sellWhole(mint);
    else if (h.kind === 'snipe' && h.adds === 0 && cv.value >= SNIPE_TP * cv.cost) sellWhole(mint);
    else if (creatorSoldNow.has(mint) && cv.value < 1.2 * cv.cost) sellWhole(mint);
    else if (h.kind === 'snipe' && age > SNIPE_HOLD && cv.value < ADD_MIN_VALUE * cv.cost) sellWhole(mint);
    else if (h.kind === 'snipe' && age > SNIPE_HARD_HOLD) sellWhole(mint);
    else if (h.kind === 'mom' && age > MOM_HOLD && cv.value < 1.2 * cv.cost) sellWhole(mint);
    else if (h.kind === 'mom' && age > 3000) sellWhole(mint);
  }

  // Profit-gated adds: only into a position already up, price still rising.
  for (const [mint, h] of held) {
    if (h.kind === 'probe' || orders.length >= orderCap) continue;
    if (pendingBuy.has(mint) || pendingSell.has(mint)) continue;
    if (now - h.lastBuySlot < ADD_GAP) continue;
    const curve = state.curves.get(mint);
    const cv = closeValue(mint);
    if (curve === undefined || curve.complete || cv === null) continue;
    const stakeCap = h.kind === 'snipe' ? SNIPE_STAKE_SOL : MOM_STAKE_SOL;
    if (cv.cost >= stakeCap || cv.value < ADD_MIN_VALUE * cv.cost) continue;
    const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
    if (price < h.lastBuyPrice) continue;
    if (h.kind === 'mom' && netFlow(tapeOf(mint), now, 20) <= 0) continue;
    const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
    const amount = Math.min(ADD_SOL, stakeCap - cv.cost, capSol, MAX_EXPOSURE_SOL - exposure);
    if (amount < 0.02) continue;
    const lamports = BigInt(Math.floor(amount * LAMPORTS));
    if (lamports > state.freeCashLamports()) continue;
    orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: BUY_SLIP_BPS });
    pendingBuy.add(mint);
    exposure += amount;
    h.adds++;
    h.lastBuySlot = now;
    h.lastBuyPrice = price;
  }

  const room = (): boolean =>
    state.committedPositionCount() + orders.filter((o) => o.side === 'buy').length <
    state.hello.caps.max_open_positions;
  let momOpen = 0;
  for (const h of held.values()) if (h.kind === 'mom') momOpen++;

  // Snipes first: they are time-critical (age <= 10 slots).
  for (const mint of traded) {
    if (orders.length >= orderCap || !room()) break;
    if (held.has(mint) || now < (cooldownUntil.get(mint) ?? 0)) continue;
    const curve = state.curves.get(mint);
    const launch = launches.get(mint);
    if (curve === undefined || curve.complete || launch === undefined) continue;
    if (curve.created_slot === null || now - curve.created_slot > SNIPE_MAX_AGE) continue;
    if (launch.devBuySol < SNIPE_MIN_DEV_SOL || launch.creatorSold) continue;
    if (launch.buyers.size > SNIPE_MAX_BUYERS) continue;
    const realSol = Number(curve.real_quote_reserves) / LAMPORTS;
    if (realSol < SNIPE_MIN_REAL) continue;
    const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
    const amount = Math.min(SNIPE_INITIAL_SOL, capSol, MAX_EXPOSURE_SOL - exposure);
    if (amount < 0.015) continue;
    const lamports = BigInt(Math.floor(amount * LAMPORTS));
    if (lamports > state.freeCashLamports()) continue;
    held.set(mint, { kind: 'snipe', entrySlot: now, lastBuySlot: now, lastBuyPrice: Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves), peakValue: 0, adds: 0 });
    orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: BUY_SLIP_BPS });
    exposure += amount;
  }

  // Momentum candidates, strongest inflow first (mint breaks ties).
  const candidates: { mint: Pubkey; net: number }[] = [];
  for (const mint of traded) {
    if (held.has(mint) || now < (cooldownUntil.get(mint) ?? 0)) continue;
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) continue;
    if (curve.created_slot === null || now - curve.created_slot < MOM_MIN_AGE) continue;
    const realSol = Number(curve.real_quote_reserves) / LAMPORTS;
    if (realSol < MOM_MIN_REAL || realSol > MOM_MAX_REAL) continue;
    const net = momentumNet(tapeOf(mint), now);
    if (net > 0) candidates.push({ mint, net });
  }
  candidates.sort((a, b) => b.net - a.net || (a.mint < b.mint ? -1 : 1));
  for (const { mint } of candidates) {
    if (orders.length >= orderCap || !room() || momOpen >= MAX_MOM) break;
    const curve = state.curves.get(mint)!;
    const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
    const amount = Math.min(MOM_INITIAL_SOL, capSol, MAX_EXPOSURE_SOL - exposure);
    if (amount < 0.03) continue;
    const lamports = BigInt(Math.floor(amount * LAMPORTS));
    if (lamports > state.freeCashLamports()) continue;
    held.set(mint, { kind: 'mom', entrySlot: now, lastBuySlot: now, lastBuyPrice: Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves), peakValue: 0, adds: 0 });
    orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: BUY_SLIP_BPS });
    exposure += amount;
    momOpen++;
  }

  // Guardrail probes: most liquid fresh coin not yet round-tripped.
  const elapsed = firstTime > 0 ? lastTime - firstTime : 0;
  const coinsWanted = Math.ceil(TARGET_COINS * Math.min(1, elapsed / PACE_SECS));
  let probeOpen = 0;
  for (const h of held.values()) if (h.kind === 'probe') probeOpen++;
  if (boughtCoins.size < coinsWanted && probeOpen === 0 && orders.length < orderCap && room()) {
    let best: Pubkey | null = null;
    let bestReal = 0;
    for (const mint of traded) {
      if (held.has(mint) || boughtCoins.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const realSol = Number(curve.real_quote_reserves) / LAMPORTS;
      if (realSol < PROBE_MIN_REAL) continue;
      if (Number(state.maxBuyLamports(mint)) / LAMPORTS < PROBE_SOL) continue;
      if (realSol > bestReal || (realSol === bestReal && best !== null && mint < best)) {
        best = mint;
        bestReal = realSol;
      }
    }
    if (best !== null) {
      const lamports = BigInt(Math.floor(PROBE_SOL * LAMPORTS));
      if (lamports <= state.freeCashLamports()) {
        const curve = state.curves.get(best)!;
        held.set(best, { kind: 'probe', entrySlot: now, lastBuySlot: now, lastBuyPrice: Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves), peakValue: 0, adds: 0 });
        orders.push({ side: 'buy', mint: best, quote_lamports: lamports, max_slippage_bps: BUY_SLIP_BPS });
      }
    }
  }

  return orders;
}

await runBot({ onBatch });
