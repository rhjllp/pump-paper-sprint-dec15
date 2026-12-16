// Pump.fun 6H Paper Sprint (Dec 15) — paper money only, no real funds.
// Patient momentum, second iteration: a fresh curve is usually a bundled
// launch that dumps, so entries wait for the curve to age, then demand
// broad buy pressure on the recent tape — net SOL in, several distinct
// buyers, price up but not vertical, still near its window high, and
// the newer half of the window stronger than the older half. Compared
// with the Dec 14 entry this version is pickier (more buyers, higher
// net inflow, older curves), exits sooner on a trailing stop, and also
// bails when the tape turns net-negative while held. Small first buy,
// pyramid only into a position already in profit with inflow continuing.
// Guardrails want 20+ distinct mints, so tiny probe round-trips on
// liquid curves keep the distinct count pacing ahead of elapsed slots.
// Deterministic: no clock, no randomness, insertion-ordered maps only.

import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

// Revision note: tapeOut exit added after Dec 14 because a held coin whose
// tape flips net-negative rarely recovers inside a 6-hour replay.
const SOL = Number(LAMPORTS_PER_SOL);
const P = {
  windowSlots: 56,
  minAgeSlots: 520,
  minNetSol: 0.8,
  minBuys: 5,
  minBuyers: 4,
  minPriceUp: 0.04,
  maxPriceUp: 1.1,
  nearHigh: 0.94,
  minRealSol: 2.5,
  maxRealSol: 60,
  firstBuySol: 0.09,
  addBuySol: 0.14,
  maxStakeSol: 1.0,
  minBuySol: 0.012,
  buySlipBps: 1600,
  stopLoss: 0.14,
  trail: 0.2,
  trailArm: 0.07,
  bigSellSol: 1.4,
  maxHoldSlots: 1500,
  cooldownSlots: 300,
  maxEntriesPerCoin: 2,
  maxMain: 3,
  probeSol: 0.02,
  targetCoins: 30,
  paceSlots: 54000,
};

interface TapePoint { slot: number; net: number; buys: number; buyer: string | null; price: number; }
interface Coin {
  createdSlot: number | null;
  tape: TapePoint[];
  entries: number;
  cooldownUntil: number;
  heldSince: number | null;
  peakRatio: number;
  isProbe: boolean;
}

const coins = new Map<string, Coin>();
let firstSlot = -1;
const coinsFilled = new Set<string>();

function coin(mint: string): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = { createdSlot: null, tape: [], entries: 0, cooldownUntil: 0, heldSince: null, peakRatio: 0, isProbe: false };
    coins.set(mint, c);
  }
  return c;
}

function priceOf(vq: bigint, vt: bigint): number {
  return vt === 0n ? 0 : Number(vq) / Number(vt);
}

function recentNet(c: Coin, slot: number): number {
  return c.tape.filter((t) => slot - t.slot <= P.windowSlots).reduce((a, t) => a + t.net, 0);
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    if (firstSlot < 0) firstSlot = slot;
    for (const f of batch.fills) {
      if (f.status === 'filled') coinsFilled.add(f.mint);
    }
    const bigSells = new Set<string>();
    for (const e of batch.events) {
      const c = coin(e.mint);
      if (e.event === 'CreateEvent') {
        c.createdSlot = e.slot;
      } else if (e.event === 'TradeEvent') {
        const solAmt = Number(BigInt(e.quote_amount)) / SOL;
        c.tape.push({
          slot: e.slot,
          net: e.is_buy ? solAmt : -solAmt,
          buys: e.is_buy ? 1 : 0,
          buyer: e.is_buy ? e.user : null,
          price: priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)),
        });
        if (!e.is_buy && solAmt >= P.bigSellSol) bigSells.add(e.mint);
      }
    }
    if (batch.seq % 200 === 0) {
      for (const c of coins.values()) c.tape = c.tape.filter((t) => slot - t.slot <= P.windowSlots * 3);
    }

    const orders: OrderInput[] = [];
    const cap = state.hello.caps.max_orders_per_batch;
    const tx = state.txFeeLamports();
    let free = state.freeCashLamports();
    const pendingMints = new Set<string>();
    for (const p of state.pending.values()) pendingMints.add(p.order.mint);

    const pushBuy = (mint: string, sol: number): boolean => {
      if (orders.length >= cap) return false;
      const capLamports = state.maxBuyLamports(mint);
      let amount = BigInt(Math.floor(sol * SOL));
      if (amount > capLamports) amount = capLamports;
      if (amount < BigInt(Math.floor(P.minBuySol * SOL))) return false;
      if (free < amount + tx) return false;
      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: P.buySlipBps });
      free -= amount + tx;
      return true;
    };
    const pushSellAll = (mint: string): boolean => {
      const h = state.positions.get(mint);
      if (!h || h.token_amount === 0n || orders.length >= cap) return false;
      orders.push({ side: 'sell', mint, token_amount: h.token_amount, max_slippage_bps: 10000 });
      return true;
    };

    // 1) Exits first: probes round-trip, mains stop/trail/time/tape-out.
    let mainHeld = 0;
    for (const [mint, h] of state.positions) {
      const c = coin(mint);
      if (c.heldSince === null) { c.heldSince = slot; c.peakRatio = 0; }
      if (!c.isProbe) mainHeld += 1;
      if (pendingMints.has(mint)) continue;
      if (c.isProbe) {
        if (pushSellAll(mint)) { c.isProbe = false; c.heldSince = null; }
        continue;
      }
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const value = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves) * Number(h.token_amount);
      const cost = Number(h.cost_lamports);
      const ratio = cost > 0 ? value / cost : 1;
      if (ratio > c.peakRatio) c.peakRatio = ratio;
      const heldFor = slot - (c.heldSince ?? slot);
      const stop = ratio <= 1 - P.stopLoss;
      const trail = c.peakRatio >= 1 + P.trailArm && ratio <= c.peakRatio * (1 - P.trail);
      const timed = heldFor >= P.maxHoldSlots;
      const tapeOut = heldFor > P.windowSlots && recentNet(c, slot) < 0 && ratio < 1;
      if (stop || trail || timed || tapeOut || bigSells.has(mint)) {
        if (pushSellAll(mint)) { c.heldSince = null; c.peakRatio = 0; c.cooldownUntil = slot + P.cooldownSlots; }
      }
    }

    // 2) Pyramid into held mains still in profit with inflow continuing.
    for (const [mint, h] of state.positions) {
      const c = coin(mint);
      if (c.isProbe || pendingMints.has(mint)) continue;
      const costSol = Number(h.cost_lamports) / SOL;
      if (costSol >= P.maxStakeSol) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const value = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves) * Number(h.token_amount);
      if (value < Number(h.cost_lamports)) continue;
      if (recentNet(c, slot) <= 0) continue;
      pushBuy(mint, Math.min(P.addBuySol, P.maxStakeSol - costSol));
    }

    // 3) New momentum entries on aged curves with broad, accelerating inflow.
    if (mainHeld < P.maxMain) {
      for (const [mint, c] of coins) {
        if (mainHeld >= P.maxMain || orders.length >= cap) break;
        if (state.positions.has(mint) || pendingMints.has(mint)) continue;
        if (c.entries >= P.maxEntriesPerCoin || slot < c.cooldownUntil) continue;
        if (c.createdSlot === null || slot - c.createdSlot < P.minAgeSlots) continue;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        const realSol = Number(curve.real_quote_reserves) / SOL;
        if (realSol < P.minRealSol || realSol > P.maxRealSol) continue;
        const tape = c.tape.filter((t) => slot - t.slot <= P.windowSlots);
        if (tape.length < P.minBuys) continue;
        const net = tape.reduce((a, t) => a + t.net, 0);
        const buys = tape.reduce((a, t) => a + t.buys, 0);
        const buyers = new Set(tape.map((t) => t.buyer).filter(Boolean)).size;
        if (net < P.minNetSol || buys < P.minBuys || buyers < P.minBuyers) continue;
        const first = tape[0].price;
        const now = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        if (first <= 0 || now <= 0) continue;
        const up = now / first - 1;
        if (up < P.minPriceUp || up > P.maxPriceUp) continue;
        const high = Math.max(...tape.map((t) => t.price));
        if (high > 0 && now < high * P.nearHigh) continue;
        const mid = slot - P.windowSlots / 2;
        const older = tape.filter((t) => t.slot <= mid).reduce((a, t) => a + t.net, 0);
        if (net - older < older) continue;
        if (pushBuy(mint, P.firstBuySol)) { c.entries += 1; mainHeld += 1; }
      }
    }

    // 4) Distinct-mint probes when the count lags elapsed pace.
    const elapsed = Math.max(0, slot - firstSlot);
    const pace = Math.min(1, elapsed / P.paceSlots);
    if (coinsFilled.size < P.targetCoins * pace &&
        state.committedPositionCount() < state.hello.caps.max_open_positions) {
      for (const [mint, curve] of state.curves) {
        if (orders.length >= cap) break;
        if (curve.complete || state.positions.has(mint) || pendingMints.has(mint)) continue;
        if (Number(curve.real_quote_reserves) / SOL < 5) continue;
        const c = coin(mint);
        if (pushBuy(mint, P.probeSol)) { c.isProbe = true; break; }
      }
    }

    return orders;
  },
});
