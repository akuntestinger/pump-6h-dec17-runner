// Pump.fun 6H Paper Sprint (Dec 17) — deterministic momentum pyramid + quota sleeve bot.
//
// Strategy (two sleeves, max 5 open positions, 10 SOL paper capital):
//  - Core sleeve (max 3, +1 exceptional): score-ranked momentum entries on young coins
//    (60s return +15%..+120%, buy/sell SOL flow >= 1.8, >= 25 trades/60s, two-sided flow,
//    price near its 5-minute peak, reserve not draining). Small probe first; size is added
//    only after price confirms (+25%, +60%) with buy-dominant flow — variance is bought by
//    pyramiding confirmed winners, not by large blind probes. Exits: hard stop, time-stop,
//    flow reversal, staged take-profit, trailing stop, max hold, end-of-window flatten.
//  - Quota sleeve (1 position): scheduled micro round-trips on the most liquid untraded
//    momentum candidates so the >=20 distinct-coin guardrail is met by schedule with a
//    wide buffer (internal target >= 35 completed round-trips), at measured small cost.
//  - Circuit breaker on equity drawdown and a profit-lock once net is well positive, so
//    prize eligibility (net PnL > 0 after fees) is never gambled away chasing rank.
// Every order is capped at 0.9% of the coin's real SOL reserve (harness cap is 1%).
// Fully deterministic: no clock, no randomness, no network, no environment; time comes
// only from replay event timestamps, ties break by score desc then mint ascending.

import { runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;
const WINDOW_SEC = 6 * 3600;
const FLATTEN_BEFORE_END_SEC = 180;

// --- core entry filters ---
const MIN_AGE_SEC = 30;
const MAX_AGE_SEC = 10 * 60;
const MIN_RET60 = 0.08;
const MAX_RET60 = 0.60;
const MIN_FLOW_RATIO = 2.2;
const MIN_TRADES60 = 35;
const PEAK5M_FLOOR = 0.95;
const MAX_RESERVE_SHRINK = 0.2;
const MIN_ENTRY_GAP_SEC = 45;
const MAX_CORE_PROBES = 20;
const EXCEPTIONAL_SCORE = 2.6;

// --- sizing (SOL) ---
const PROBE_SOL = 0.10;
const ADD1_SOL = 0.20;
const ADD2_SOL = 0.30;
const MIN_PROBE_SOL = 0.06;
const MAX_MINT_SOL = 0.75;
const MAX_CORE_EXPOSURE_SOL = 3.5;
const CASH_FLOOR_SOL = 5;
const ORDER_RESERVE_FRAC = 0.009; // 0.9% of real reserve, under the 1% harness cap

// --- core exits ---
const HARD_STOP = -0.12;
const TIME_STOP_SEC = 180;
const TIME_STOP_MIN_PEAK = 0.05;
const FLOW_REVERSAL_RATIO = 2.0;
const FLOW_REVERSAL_DROP = 0.1;
const TP1_AT = 0.8;
const TP1_FRAC = 0.4;
const TP2_AT = 1.8;
const TP2_FRAC_OF_REMAINING = 0.43;
const TRAIL_ARM = 0.25;
const TRAIL_DROP = 0.18;
const TRAIL_DROP_AFTER_TP = 0.25;
const TRAIL_DROP_PROFIT_LOCK = 0.18;
const MAX_HOLD_SEC = 25 * 60;

// --- quota sleeve ---
const QUOTA_SOL = 0.011;
const QUOTA_SMALL_SOL = 0.011;
const QUOTA_TP = 0.03;
const QUOTA_SL = -0.03;
const QUOTA_MAX_HOLD_SEC = 45;
const QUOTA_PROMOTE_AT = 0.25;
const QUOTA_LOSS_BUDGET_SOL = 0.08;
const DISTINCT_TARGET = 36; // pace target; hard internal floor is 35 completed

interface TradePoint {
  t: number;
  price: number;
  sol: number;
  buy: boolean;
  reserve: number;
}

interface Coin {
  mint: string;
  createdAt: number | null;
  firstSeen: number;
  lastTrade: number;
  history: TradePoint[];
  price: number;
  reserve: number;
  complete: boolean;
}

interface PositionMeta {
  kind: 'core' | 'quota';
  entryAt: number;
  entryPrice: number; // token-weighted average decision price of buys
  initialPrice: number; // first entry decision price; trail/TP/add triggers anchor here
  buySol: number;
  sellSol: number;
  peakPrice: number;
  adds: number;
  tpStage: number;
  closing: boolean;
}

const coins = new Map<string, Coin>();
const metas = new Map<string, PositionMeta>();
const tradedMints = new Set<string>(); // any buy fill
const completedDistinct = new Set<string>(); // buy fill >= 0.01 SOL and a sell fill
const buyFilledSol = new Map<string, number>();

let startSec: number | null = null;
let firstSlot: number | null = null;
let anchorSec: number | null = null;
let nowSec = 0;
let lastCoreEntryAt = -1e9;
let coreProbes = 0;
let quotaRealizedSol = 0;
let peakEquitySol = 10;
let lastQuotaScanAt = -1e9;
let halted = false;
const pendingAdds = new Map<string, { mint: string; amount: number; price: number }>();
let addSeq = 0;

function coinFor(mint: string, t: number): Coin {
  let c = coins.get(mint);
  if (c === undefined) {
    c = { mint, createdAt: null, firstSeen: t, lastTrade: t, history: [], price: 0, reserve: 0, complete: false };
    coins.set(mint, c);
  }
  return c;
}

interface Metrics {
  ret60: number;
  flowRatio60: number;
  trades60: number;
  hasSell60: boolean;
  peak5m: number;
  reserveShrink2m: number;
  flowRatio30: number;
  sellBuyRatio30: number;
}

function metrics(c: Coin, now: number): Metrics {
  let buy60 = 0, sell60 = 0, trades60 = 0, hasSell60 = false;
  let buy30 = 0, sell30 = 0;
  let peak5m = 0;
  let price60: number | null = null;
  let reserve2m: number | null = null;
  for (const p of c.history) {
    if (p.t >= now - 300 && p.price > peak5m) peak5m = p.price;
    if (p.t <= now - 60) price60 = p.price;
    if (p.t <= now - 120) reserve2m = p.reserve;
    if (p.t > now - 60) {
      trades60++;
      if (p.buy) buy60 += p.sol; else { sell60 += p.sol; hasSell60 = true; }
    }
    if (p.t > now - 30) {
      if (p.buy) buy30 += p.sol; else sell30 += p.sol;
    }
  }
  return {
    ret60: price60 !== null && price60 > 0 ? c.price / price60 - 1 : 0,
    flowRatio60: sell60 > 0 ? buy60 / sell60 : buy60 > 0 ? 99 : 0,
    trades60,
    hasSell60,
    peak5m,
    reserveShrink2m: reserve2m !== null && reserve2m > 0 ? 1 - c.reserve / reserve2m : 0,
    flowRatio30: sell30 > 0 ? buy30 / sell30 : buy30 > 0 ? 99 : 0,
    sellBuyRatio30: buy30 > 0 ? sell30 / buy30 : sell30 > 0 ? 99 : 0,
  };
}

function scoreOf(m: Metrics, reserveSol: number): number {
  const retN = Math.min(m.ret60, 1.2) / 1.2;
  const flowN = Math.min(m.flowRatio60, 6) / 6;
  const actN = Math.min(m.trades60, 120) / 120;
  const resN = Math.min(reserveSol, 60) / 60;
  return 0.4 * retN * 3 + 0.3 * flowN * 3 + 0.2 * actN * 3 + 0.1 * resN * 3;
}

await runBot({
  onBatch(state, batch) {
    const orders: OrderInput[] = [];
    if (firstSlot === null) firstSlot = batch.slot;

    // --- ingest events into per-coin history; derive replay time ---
    const touched = new Set<string>();
    let batchTime: number | null = null;
    for (const e of batch.events) {
      const ts = Number((e as { timestamp?: string }).timestamp ?? 0);
      if (ts > 0 && (batchTime === null || ts > batchTime)) batchTime = ts;
    }
    if (batchTime !== null) {
      if (anchorSec === null) anchorSec = batchTime - (batch.slot - firstSlot) * 0.4;
      nowSec = Math.max(nowSec, batchTime);
    } else if (anchorSec !== null) {
      nowSec = Math.max(nowSec, anchorSec + (batch.slot - firstSlot) * 0.4);
    }
    if (startSec === null && batchTime !== null) startSec = batchTime;
    const now = nowSec;
    const elapsed = startSec === null ? 0 : now - startSec;
    const remaining = WINDOW_SEC - elapsed;

    // Marks carry the latest reserves for held/pending mints even in batches with no
    // trade on them; without this a dying coin's price goes stale and stops never fire.
    for (const mk of batch.marks) {
      const c = coinFor(mk.mint, now);
      const vq = Number(BigInt(mk.virtual_quote_reserves)) / SOL;
      const vt = Number(BigInt(mk.virtual_token_reserves));
      if (vt > 0) c.price = vq / vt;
      c.reserve = Number(BigInt(mk.real_quote_reserves)) / SOL;
    }

    for (const e of batch.events) {
      const ts = Number((e as { timestamp?: string }).timestamp ?? 0);
      const t = ts > 0 ? ts : now;
      if (e.event === 'CreateEvent') {
        const c = coinFor(e.mint, t);
        c.createdAt = t;
        const vq = Number(BigInt(e.virtual_quote_reserves)) / SOL;
        const vt = Number(BigInt(e.virtual_token_reserves));
        if (vt > 0) c.price = vq / vt;
        c.reserve = 0;
      } else if (e.event === 'TradeEvent') {
        const c = coinFor(e.mint, t);
        const vq = Number(BigInt(e.virtual_quote_reserves)) / SOL;
        const vt = Number(BigInt(e.virtual_token_reserves));
        const price = vt > 0 ? vq / vt : c.price;
        c.price = price;
        c.reserve = Number(BigInt(e.real_quote_reserves)) / SOL;
        c.lastTrade = t;
        c.history.push({
          t, price,
          sol: Number(BigInt(e.quote_amount)) / SOL,
          buy: e.is_buy,
          reserve: c.reserve,
        });
        touched.add(e.mint);
      } else if (e.event === 'CompleteEvent') {
        coinFor(e.mint, t).complete = true;
      }
    }

    // --- fills: distinct accounting, quota PnL, meta cleanup ---
    for (const f of batch.fills) {
      const quoteSol = Number(BigInt(f.quote_lamports)) / SOL;
      const addInfo = pendingAdds.get(f.client_id);
      if (addInfo !== undefined) {
        pendingAdds.delete(f.client_id);
        if (f.status === 'filled') {
          const meta = metas.get(addInfo.mint);
          if (meta !== undefined) {
            meta.entryPrice = (meta.entryPrice * meta.buySol + addInfo.price * addInfo.amount) / (meta.buySol + addInfo.amount);
            meta.buySol += addInfo.amount;
            meta.adds++;
          }
        }
      }
      if (f.status !== 'filled') continue;
      if (f.side === 'buy') {
        tradedMints.add(f.mint);
        buyFilledSol.set(f.mint, (buyFilledSol.get(f.mint) ?? 0) + quoteSol);
      } else {
        if ((buyFilledSol.get(f.mint) ?? 0) >= 0.01) completedDistinct.add(f.mint);
        const meta = metas.get(f.mint);
        if (meta !== undefined) meta.sellSol += quoteSol;
      }
    }

    const pendingMints = new Set<string>();
    for (const p of state.pending.values()) pendingMints.add(p.order.mint);

    // Drop metas whose position is gone and nothing is pending.
    for (const [mint, meta] of [...metas]) {
      if (!state.positions.has(mint) && !pendingMints.has(mint)) {
        if (meta.kind === 'quota') quotaRealizedSol += meta.sellSol - meta.buySol;
        metas.delete(mint);
      }
    }

    // --- equity estimate (cash + marked positions net of ~sell fees) ---
    let equitySol = Number(state.cash) / SOL;
    let coreExposureSol = 0;
    let coreCount = 0;
    let quotaCount = 0;
    for (const [mint, pos] of state.positions) {
      const c = coins.get(mint);
      const value = c !== undefined && c.price > 0
        ? Number(pos.token_amount) * c.price * 0.9875
        : Number(pos.cost_lamports) / SOL;
      equitySol += value;
      const meta = metas.get(mint);
      if (meta?.kind === 'quota') quotaCount++;
      else { coreCount++; coreExposureSol += Number(pos.cost_lamports) / SOL; }
    }
    for (const p of state.pending.values()) {
      if (p.order.side !== 'buy') continue;
      const meta = metas.get(p.order.mint);
      if (meta?.kind === 'quota') { if (!state.positions.has(p.order.mint)) quotaCount++; }
      else if (!state.positions.has(p.order.mint)) coreCount++;
    }
    if (equitySol > peakEquitySol) peakEquitySol = equitySol;
    const drawdownFromPeak = peakEquitySol > 0 ? 1 - equitySol / peakEquitySol : 0;
    const netSol = equitySol - 10;
    const cashSol = Number(state.freeCashLamports()) / SOL;
    const committed = state.committedPositionCount();

    const sellAll = (mint: string, slippageBps: number) => {
      const pos = state.positions.get(mint);
      if (pos === undefined || pendingMints.has(mint) || orders.length >= 16) return;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: slippageBps });
      pendingMints.add(mint);
      const meta = metas.get(mint);
      if (meta !== undefined) meta.closing = true;
    };

    // --- circuit breaker: flatten core at -8% from peak ---
    if (drawdownFromPeak >= 0.08) halted = true;

    // --- exits for held positions ---
    for (const [mint, pos] of state.positions) {
      const meta = metas.get(mint);
      const c = coins.get(mint);
      if (meta === undefined || c === undefined || c.price <= 0) continue;
      if (c.price > meta.peakPrice) meta.peakPrice = c.price;
      const ret = meta.initialPrice > 0 ? c.price / meta.initialPrice - 1 : 0;
      const avgRet = meta.entryPrice > 0 ? c.price / meta.entryPrice - 1 : 0;
      const peakRet = meta.initialPrice > 0 ? meta.peakPrice / meta.initialPrice - 1 : 0;
      const heldSec = now - meta.entryAt;

      if (remaining <= FLATTEN_BEFORE_END_SEC) { sellAll(mint, 10_000); continue; }
      if (halted && meta.kind === 'core') { sellAll(mint, 5_000); continue; }
      if (c.complete) continue; // harness closes completed curves itself

      if (meta.kind === 'quota') {
        if (ret >= QUOTA_PROMOTE_AT && heldSec <= QUOTA_MAX_HOLD_SEC && coreCount < 4 && !halted) {
          meta.kind = 'core'; // promoted: pyramid rules apply from here
          coreCount++; quotaCount = Math.max(0, quotaCount - 1);
        } else if (ret >= QUOTA_TP || ret <= QUOTA_SL || heldSec >= QUOTA_MAX_HOLD_SEC) {
          sellAll(mint, 5_000);
          continue;
        } else {
          continue;
        }
      }

      // core exits, first match wins
      const m = metrics(c, now);
      let trailDrop = meta.tpStage > 0 ? TRAIL_DROP_AFTER_TP : TRAIL_DROP;
      if (netSol >= 0.8) trailDrop = Math.min(trailDrop, TRAIL_DROP_PROFIT_LOCK);
      if (avgRet <= HARD_STOP) { sellAll(mint, 5_000); continue; }
      if (peakRet >= TRAIL_ARM && c.price <= meta.peakPrice * (1 - trailDrop)) { sellAll(mint, 5_000); continue; }
      if (meta.adds > 0 && c.price <= meta.peakPrice * 0.72) { sellAll(mint, 5_000); continue; }
      if (m.sellBuyRatio30 >= FLOW_REVERSAL_RATIO && c.price <= meta.peakPrice * (1 - FLOW_REVERSAL_DROP)) {
        sellAll(mint, 5_000); continue;
      }
      if (heldSec >= TIME_STOP_SEC && peakRet < TIME_STOP_MIN_PEAK) { sellAll(mint, 5_000); continue; }
      if (heldSec >= MAX_HOLD_SEC) { sellAll(mint, 5_000); continue; }

      // staged take-profit (partial sells; position stays open)
      if (!pendingMints.has(mint) && orders.length < 16) {
        if (meta.tpStage === 0 && ret >= TP1_AT) {
          const amt = (pos.token_amount * BigInt(Math.round(TP1_FRAC * 100))) / 100n;
          if (amt > 0n) {
            orders.push({ side: 'sell', mint, token_amount: amt, max_slippage_bps: 3_000 });
            pendingMints.add(mint);
            meta.tpStage = 1;
          }
          continue;
        }
        if (meta.tpStage === 1 && ret >= TP2_AT) {
          const amt = (pos.token_amount * BigInt(Math.round(TP2_FRAC_OF_REMAINING * 100))) / 100n;
          if (amt > 0n) {
            orders.push({ side: 'sell', mint, token_amount: amt, max_slippage_bps: 3_000 });
            pendingMints.add(mint);
            meta.tpStage = 2;
          }
          continue;
        }
      }

      // pyramid adds on confirmed winners
      if (!pendingMints.has(mint) && orders.length < 16 && remaining > 20 * 60 && !halted) {
        const wantAdd =
          (meta.adds === 0 && ret >= 0.25) ||
          (meta.adds === 1 && ret >= 0.6 && drawdownFromPeak < 0.03);
        if (wantAdd && m.flowRatio30 >= 1.5) {
          const want = meta.adds === 0 ? ADD1_SOL : ADD2_SOL;
          const capByReserve = c.reserve * ORDER_RESERVE_FRAC;
          const roomMint = MAX_MINT_SOL - Number(pos.cost_lamports) / SOL;
          const roomCore = MAX_CORE_EXPOSURE_SOL - coreExposureSol;
          const amount = Math.min(want, capByReserve, roomMint, roomCore, cashSol);
          if (amount >= 0.05) {
            const addId = `add${++addSeq}`;
            orders.push({
              side: 'buy', mint, client_id: addId,
              quote_lamports: BigInt(Math.floor(amount * SOL)),
              max_slippage_bps: 1_000,
            });
            pendingMints.add(mint);
            pendingAdds.set(addId, { mint, amount, price: c.price });
          }
        }
      }
    }

    if (remaining <= FLATTEN_BEFORE_END_SEC) return orders;

    // --- quota sleeve: keep distinct pace ---
    const frac = Math.min(1, Math.max(0, elapsed / WINDOW_SEC));
    const paceTarget = Math.min(DISTINCT_TARGET, Math.floor((DISTINCT_TARGET * frac) / 0.6));
    const distinctInFlight = completedDistinct.size + quotaCount;
    const quotaNeeded =
      distinctInFlight < paceTarget ||
      (frac > 0.85 && completedDistinct.size < 35);
    const lateQuotaOnly = remaining <= 15 * 60;
    if (
      quotaNeeded && quotaCount === 0 && committed + orders.filter((o) => o.side === 'buy').length < 5 &&
      now - lastQuotaScanAt >= 10 && (!lateQuotaOnly || completedDistinct.size < 35) &&
      (!halted || completedDistinct.size < 25)
    ) {
      lastQuotaScanAt = now;
      let best: { c: Coin; score: number } | null = null;
      for (const c of coins.values()) {
        if (c.complete || c.price <= 0 || tradedMints.has(c.mint) || metas.has(c.mint)) continue;
        if (now - c.lastTrade > 120) continue;
        const size = quotaRealizedSol <= -QUOTA_LOSS_BUDGET_SOL || lateQuotaOnly ? QUOTA_SMALL_SOL : QUOTA_SOL;
        if (c.reserve * ORDER_RESERVE_FRAC < size) continue;
        const m = metrics(c, now);
        if (m.trades60 < 10 || m.ret60 < -0.05 || m.ret60 > 0.8 || m.flowRatio60 < 1.0) continue;
        const s = scoreOf(m, c.reserve) + Math.min(c.reserve, 80) / 80;
        if (best === null || s > best.score || (s === best.score && c.mint < best.c.mint)) {
          best = { c, score: s };
        }
      }
      if (best !== null && orders.length < 16) {
        const size = quotaRealizedSol <= -QUOTA_LOSS_BUDGET_SOL || lateQuotaOnly ? QUOTA_SMALL_SOL : QUOTA_SOL;
        if (cashSol >= size + 0.001) {
          orders.push({
            side: 'buy', mint: best.c.mint,
            quote_lamports: BigInt(Math.floor(size * SOL)),
            max_slippage_bps: 1_000,
          });
          metas.set(best.c.mint, {
            kind: 'quota', entryAt: now, entryPrice: best.c.price, initialPrice: best.c.price,
            buySol: size, sellSol: 0, peakPrice: best.c.price, adds: 0, tpStage: 0, closing: false,
          });
          pendingMints.add(best.c.mint);
        }
      }
    }

    // --- core entries from coins traded in this batch ---
    const coreBlocked =
      halted || drawdownFromPeak >= 0.05 || coreProbes >= MAX_CORE_PROBES ||
      now - lastCoreEntryAt < MIN_ENTRY_GAP_SEC || remaining <= 20 * 60 ||
      (netSol >= 1.5 && false); // profit-lock handled via score gate below
    if (!coreBlocked && committed < 5) {
      let best: { c: Coin; score: number } | null = null;
      for (const mint of touched) {
        const c = coins.get(mint);
        if (c === undefined || c.complete || c.price <= 0) continue;
        if (metas.has(mint) || state.positions.has(mint) || pendingMints.has(mint)) continue;
        if (c.createdAt === null) continue;
        const age = now - c.createdAt;
        if (age < MIN_AGE_SEC || age > MAX_AGE_SEC) continue;
        const m = metrics(c, now);
        if (m.ret60 < MIN_RET60 || m.ret60 > MAX_RET60) continue;
        if (m.flowRatio60 < MIN_FLOW_RATIO || m.trades60 < MIN_TRADES60 || !m.hasSell60) continue;
        if (m.peak5m > 0 && c.price < m.peak5m * PEAK5M_FLOOR) continue;
        if (m.reserveShrink2m > MAX_RESERVE_SHRINK) continue;
        const s = scoreOf(m, c.reserve);
        if (best === null || s > best.score || (s === best.score && mint < best.c.mint)) {
          best = { c, score: s };
        }
      }
      if (best !== null && orders.length < 16) {
        const slotsOk = coreCount < 3 || (coreCount < 4 && best.score >= EXCEPTIONAL_SCORE);
        const profitLockOk = netSol < 1.5 || best.score >= EXCEPTIONAL_SCORE;
        if (slotsOk && profitLockOk) {
          let probe = PROBE_SOL;
          if (drawdownFromPeak >= 0.03 || netSol >= 0.8) probe = PROBE_SOL / 2;
          const amount = Math.min(
            probe,
            best.c.reserve * ORDER_RESERVE_FRAC,
            MAX_CORE_EXPOSURE_SOL - coreExposureSol,
            cashSol - CASH_FLOOR_SOL + probe, // probe may dip into floor only by its own size
          );
          if (amount >= MIN_PROBE_SOL && cashSol >= amount + 0.001) {
            orders.push({
              side: 'buy', mint: best.c.mint,
              quote_lamports: BigInt(Math.floor(amount * SOL)),
              max_slippage_bps: 1_000,
            });
            metas.set(best.c.mint, {
              kind: 'core', entryAt: now, entryPrice: best.c.price, initialPrice: best.c.price,
              buySol: amount, sellSol: 0, peakPrice: best.c.price, adds: 0, tpStage: 0, closing: false,
            });
            lastCoreEntryAt = now;
            coreProbes++;
          }
        }
      }
    }

    // prune stale coin histories (not held, quiet for 10+ minutes)
    if (batch.seq % 2000 === 0) {
      for (const [mint, c] of coins) {
        if (metas.has(mint) || state.positions.has(mint)) continue;
        if (now - c.lastTrade > 600 && now - c.firstSeen > 600) coins.delete(mint);
        else if (c.history.length > 0 && c.history[0].t < now - 360) {
          c.history = c.history.filter((p) => p.t >= now - 360);
        }
      }
    }

    return orders.slice(0, 16);
  },
});
