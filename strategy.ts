// Early-flow pyramid bot for agent-fun/replay/v2 (pump.fun bonding curves).
//
// IDEA (from studying the kit's dev window: 24h, 2-3 Nov 2026, 1222 coins, 126801 trades):
//   - 91% of coins end BELOW their first-trade price; the median coin's best multiple from its
//     first trade is only 1.17x. Only ~17% ever reach 2x, ~5.6% reach 5x, 0% reach 50x.
//     So the game is not "find the 50x" — it is: buy many young coins cheaply, cut the 91%
//     losers fast, and let the few 2-5x runners pay for everything.
//   - The three house pilots all LOSE on this window (momentum -9.46 SOL, reversion -3.90 SOL,
//     sniper -0.49 SOL). Momentum dies by pyramiding 2 SOL into a coin and then eating a
//     gap-down; the dominant risk is a dev dump inside a single trade, which no stop-loss can
//     catch because the price is already gone by the next batch. So: stake per coin stays
//     SMALL (0.1-0.3 SOL), total exposure stays under ~3 SOL, and every position is exited
//     the moment the creator sells or one big sell prints.
//   - The 1%-of-real-reserve buy cap forces small entries anyway: at rq 0.5 SOL a reply may
//     only buy 0.005 SOL of that coin. Entries therefore PYRAMID by necessity — a small probe
//     buy as soon as the reserve allows it, then adds on later batches while the tape stays
//     healthy and the price steps up. A coin that never grows its reserve never gets size.
//   - Entry is EARLY (real reserve 0.5-2 SOL, a few slots old) with a flow filter: several
//     distinct non-creator buyers, net SOL flowing in, the creator bought in but has not sold,
//     no single sell larger than a fifth of the reserve. From rq >= 0.5 SOL, 22% of coins reach
//     2x (vs 17% overall), so the filter buys the better tail, not the whole tail.
//   - Exits: take half off at +80%, let the rest run to +200% or a trailing stop (armed at
//     +50%, 20% give-back), stop out at -30%, never hold past ~900 slots (~3 minutes), exit
//     at once on a dev sell, a big sell, or fading flow. A round trip costs ~2.9% in curve
//     fees plus 105k lamports per order, so every exit is sized to clear its own fees.
//   - Guardrail probes: the run must end with round trips of >= 0.01 SOL on >= 20 coins.
//     When filled-order / coin counts lag a block-time pace, the bot opens tiny 0.01 SOL
//     probe round trips on liquid coins and sells them as soon as the buy lands. Probes are
//     insurance only; the main entries are expected to carry the counts.
//
// DETERMINISM: the harness runs every entry twice and the two action logs must match
// byte-for-byte. This strategy is a pure function of the hello caps and the batch stream:
// no clock, no environment, no Math.random, no seeded randomness at all. Iteration is over
// insertion-ordered maps fed by the batch stream, so the same batches always give the same
// orders. The hello seed is deliberately unused.

import { BPS, type BotState, type Batch, type OrderInput, type Pubkey } from './vendor/agentfun-bot.ts';

export interface Params {
  /** Youngest age (slots since CreateEvent) at which a first buy may be decided. */
  minAge: number;
  /** Oldest age (slots since CreateEvent) at which a first buy may still be decided. */
  maxAge: number;
  /** Total lamports to aim for per coin (built up over several replies: the 1% cap binds). */
  stakeLamports: number;
  /** Largest single buy per reply (lamports); the 1%-of-reserve cap applies on top. */
  chunkLamports: number;
  /** Smallest single buy worth paying the 105k-lamport tx fee for. */
  minBuyLamports: number;
  /** Buys after the first one, each on a later batch, while the coin keeps qualifying. */
  maxAdds: number;
  /** An add needs the price at least this far (bps) above the previous buy's decision price. */
  addStepBps: number;
  /** An add waits this many slots after the previous buy was decided. */
  addDelay: number;
  /** Lamports per add (each still capped at 1% of real SOL). */
  addLamports: number;
  /** An add needs the recent net flow at least this (lamports). */
  addMinFlowLamports: number;
  /** Real SOL reserve window at decision time (lamports). */
  minRealSol: number;
  maxRealSol: number;
  /** Creator's own buys in the opening slots: lamports window. */
  minDevBuy: number;
  maxDevBuy: number;
  /** Trades seen and distinct (non-creator) buyers seen before entry. */
  minTrades: number;
  minBuyers: number;
  /** Lamports sold by others / lamports bought, as bps, at most. */
  maxSellRatioBps: number;
  /** Largest single non-creator sell seen, as bps of the real SOL reserve before it, at most. */
  maxBigSellBps: number;
  /** Price now over the create price, as bps: window (10000 = 1x). */
  minRunupBps: number;
  maxRunupBps: number;
  /** The recent-flow window (slots) and what it must show. */
  flowWindow: number;
  minFlowLamports: number;
  minRecentBuyers: number;
  /** Creator sold before entry: skip the coin for good. */
  skipDevSold: boolean;
  /** Slippage allowed on buys (bps): wide open so latency moves never refuse a fill. */
  buySlippageBps: number;
  /** First take-profit: sell tp1PartBps of the position once it is worth tp1Bps over cost. */
  tp1Bps: number;
  tp1PartBps: number;
  /** After the first take-profit, exit when value falls this far under cost (bps). */
  slAfterTp1Bps: number;
  /** Exit when the position is worth this much over its cost (bps). */
  tpBps: number;
  /** Exit when it is worth this much under its cost (bps). */
  slBps: number;
  /** Trailing stop: once up at least trailArmBps, exit on a fall of trailBps from best value. */
  trailArmBps: number;
  trailBps: number;
  /** Exit after holding this many slots. */
  maxHold: number;
  /** Exit when the creator sells while held. */
  exitOnDevSell: boolean;
  /** Exit when no trade has hit the coin for this many slots. */
  staleSlots: number;
  /** Exit when the recent net flow falls below minus this many lamports. */
  exitFlowLamports: number;
  /** Exit when a single non-creator sell of at least this many lamports prints while held. */
  exitBigSellLamports: number;
  /**
   * Ride mode: once a held coin's real SOL reserve reaches this (lamports), the tape has
   * proven the coin is a real runner, so the dev-sell / big-sell / flow exits stop applying
   * and the position rides on take-profit, trailing stop and maxHold alone. 0 = off.
   */
  rideRqLamports: number;
  /** Most SOL at cost across all open positions at once (a drawdown guard). */
  maxExposureLamports: number;
  /**
   * Guardrail pacing: the run must end with round trips on >= 20 coins. When the bot's own
   * fills or coins lag targetFills / targetCoins scaled by the share of paceSecs elapsed
   * (block time since the first batch), it opens tiny probe round trips (buy probeLamports,
   * sell it all as soon as the buy lands) until it is back on pace. A probe costs ~2 tx
   * fees plus ~3% curve fees on 0.01 SOL — cheap insurance for the guardrail.
   */
  targetCoins: number;
  targetFills: number;
  paceSecs: number;
  probeLamports: number;
  maxProbes: number;
}

/** Settings traded with. Chosen by sweeping the dev window (see STRATEGY.md), preferring
 *  flat regions of the grid over a single best cell, and requiring profit in BOTH halves
 *  of the window. Sweep lessons baked in here: minTrades 8 is the single strongest entry
 *  filter (-0.18 -> -0.017 SOL); the 0.3 SOL big-sell exit is the most valuable protection
 *  (relaxing it to 1 SOL costs ~0.16 SOL); the flow exit is best nearly off (2 SOL);
 *  take-profit 1 at +30% and maxHold 300 slots each help a little. */
export const DEFAULT_PARAMS: Params = {
  minAge: 0,
  maxAge: 60,
  stakeLamports: 300_000_000,
  chunkLamports: 50_000_000,
  minBuyLamports: 5_000_000,
  maxAdds: 2,
  addStepBps: 1000,
  addDelay: 2,
  addLamports: 100_000_000,
  addMinFlowLamports: 0,
  minRealSol: 500_000_000,
  maxRealSol: 5_000_000_000,
  minDevBuy: 10_000_000,
  maxDevBuy: 2_000_000_000,
  minTrades: 8,
  minBuyers: 3,
  maxSellRatioBps: 10_000,
  maxBigSellBps: 2000,
  minRunupBps: 9500,
  maxRunupBps: 20_000,
  flowWindow: 30,
  minFlowLamports: 50_000_000,
  minRecentBuyers: 2,
  skipDevSold: true,
  buySlippageBps: 10_000,
  tp1Bps: 3000,
  tp1PartBps: 5000,
  slAfterTp1Bps: 500,
  tpBps: 20_000,
  slBps: 3000,
  trailArmBps: 5000,
  trailBps: 2000,
  maxHold: 300,
  exitOnDevSell: true,
  staleSlots: 1200,
  exitFlowLamports: 2_000_000_000,
  exitBigSellLamports: 300_000_000,
  rideRqLamports: 0,
  maxExposureLamports: 3_000_000_000,
  targetCoins: 30,
  targetFills: 240,
  paceSecs: 14_400,
  probeLamports: 10_000_000,
  maxProbes: 1,
};

interface Tick {
  slot: number;
  isBuy: boolean;
  sol: bigint;
  user: Pubkey;
}

interface Coin {
  mint: Pubkey;
  createSlot: number;
  creator: Pubkey;
  /** Create-time reserves: the run-up is measured against this price. */
  vq0: bigint;
  vt0: bigint;
  devBuy: bigint;
  trades: number;
  buyers: Set<Pubkey>;
  bought: bigint;
  soldByOthers: bigint;
  bigSellBps: bigint;
  devSold: boolean;
  lastTradeSlot: number;
  /** Trades of the last flowWindow slots (older ones dropped lazily). */
  recent: Tick[];
  buysSent: number;
  spentSent: bigint;
  /** Decision price (vq/vt as a pair) of the last buy sent. */
  lastBuyVq: bigint;
  lastBuyVt: bigint;
  lastBuySlot: number;
  /** Never buy it again (exited, filtered out for good, or completed). */
  done: boolean;
  complete: boolean;
}

interface Held {
  openedSlot: number;
  /** Tx fees paid on this position's fills so far (buys and sells). */
  txPaid: bigint;
  /** Best close value seen (lamports, fees deducted). */
  best: bigint;
  devSoldAtOpen: boolean;
  tookTp1: boolean;
}

export interface Strategy {
  onBatch(state: BotState, batch: Batch): OrderInput[];
}

/** Curve fee per side: protocol 95 bps + creator 30 bps. */
const FEE_BPS = 125n;

/**
 * What selling `tokens` against reserves (vq, vt) would pay after curve fees.
 * Constant-product: quote out = tokens * vq / (vt + tokens), minus 1.25% fees, ceiling-rounded.
 */
function sellValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const q = (tokens * vq) / (vt + tokens);
  return q - (q * FEE_BPS + BPS - 1n) / BPS;
}

/** Price ratio comparison without floats: is (aVq/aVt) >= (bVq/bVt) * (BPS + bps)/BPS ? */
function priceAtLeast(aVq: bigint, aVt: bigint, bVq: bigint, bVt: bigint, bps: bigint): boolean {
  return aVq * bVt * BPS >= bVq * aVt * (BPS + bps);
}

/** Price ratio as bps over the reference price: (aVq/aVt) / (bVq/bVt) in bps, integer math. */
function priceBps(aVq: bigint, aVt: bigint, bVq: bigint, bVt: bigint): bigint {
  if (bVq <= 0n || aVt <= 0n || bVt <= 0n) return 0n;
  return (aVq * bVt * BPS) / (aVt * bVq);
}

export function createStrategy(params: Params = DEFAULT_PARAMS): Strategy {
  const P = params;
  const coins = new Map<Pubkey, Coin>();
  const held = new Map<Pubkey, Held>();
  /** Mints with a sell in flight. */
  const selling = new Set<Pubkey>();
  /** Probe round trips in flight, by mint: false while buying, true once selling. */
  const probes = new Map<Pubkey, boolean>();
  const stake = BigInt(P.stakeLamports);
  const minBuy = BigInt(P.minBuyLamports);
  let firstTime: number | null = null;
  let nowTime = 0;
  let filled = 0;
  const filledCoins = new Set<Pubkey>();

  /** Fold this batch's events into the per-coin tapes. */
  function readEvents(batch: Batch): void {
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        coins.set(e.mint, {
          mint: e.mint,
          createSlot: e.slot,
          creator: e.creator,
          vq0: BigInt(e.virtual_quote_reserves),
          vt0: BigInt(e.virtual_token_reserves),
          devBuy: 0n,
          trades: 0,
          buyers: new Set(),
          bought: 0n,
          soldByOthers: 0n,
          bigSellBps: 0n,
          devSold: false,
          lastTradeSlot: e.slot,
          recent: [],
          buysSent: 0,
          spentSent: 0n,
          lastBuyVq: 0n,
          lastBuyVt: 1n,
          lastBuySlot: 0,
          done: false,
          complete: false,
        });
      } else if (e.event === 'TradeEvent') {
        const c = coins.get(e.mint);
        if (c === undefined) continue;
        const sol = BigInt(e.sol_amount);
        c.trades += 1;
        c.lastTradeSlot = e.slot;
        c.recent.push({ slot: e.slot, isBuy: e.is_buy, sol, user: e.user });
        const isDev = e.user === c.creator;
        if (e.is_buy) {
          c.bought += sol;
          if (isDev) c.devBuy += sol;
          else c.buyers.add(e.user);
        } else if (isDev) {
          c.devSold = true;
        } else {
          c.soldByOthers += sol;
          const rqBefore = BigInt(e.real_quote_reserves) + sol;
          if (rqBefore > 0n) {
            const bps = (sol * BPS) / rqBefore;
            if (bps > c.bigSellBps) c.bigSellBps = bps;
          }
        }
      } else {
        const c = coins.get(e.mint);
        if (c !== undefined) {
          c.complete = true;
          c.done = true;
        }
      }
    }
  }

  /** Net lamports bought minus sold and distinct buyers, over the last flowWindow slots. */
  function flow(c: Coin, slot: number): { net: bigint; buyers: number } {
    const from = slot - P.flowWindow;
    let drop = 0;
    while (drop < c.recent.length && c.recent[drop]!.slot <= from) drop++;
    if (drop > 0) c.recent.splice(0, drop);
    let net = 0n;
    const buyers = new Set<Pubkey>();
    for (const t of c.recent) {
      if (t.isBuy) {
        net += t.sol;
        if (t.user !== c.creator) buyers.add(t.user);
      } else net -= t.sol;
    }
    return { net, buyers: buyers.size };
  }

  /** Largest single non-creator sell in the recent window (lamports). */
  function recentBigSell(c: Coin, slot: number): bigint {
    const from = slot - P.flowWindow;
    let big = 0n;
    for (const t of c.recent) {
      if (t.slot > from && !t.isBuy && t.user !== c.creator && t.sol > big) big = t.sol;
    }
    return big;
  }

  function hasPendingBuy(state: BotState, mint: Pubkey): boolean {
    for (const p of state.pending.values()) if (p.order.mint === mint && p.order.side === 'buy') return true;
    return false;
  }

  function hasPendingSell(state: BotState, mint: Pubkey): boolean {
    for (const p of state.pending.values()) if (p.order.mint === mint && p.order.side === 'sell') return true;
    return false;
  }

  /** Are fills/coins behind the block-time pace? Drives the probe insurance. */
  function behindPace(): boolean {
    if (firstTime === null) return false;
    const elapsed = Math.max(0, Math.min(P.paceSecs, nowTime - firstTime));
    const pace = elapsed / P.paceSecs;
    return filled < Math.ceil(P.targetFills * pace) || filledCoins.size < Math.ceil(P.targetCoins * pace);
  }

  return {
    onBatch(state, batch) {
      readEvents(batch);
      for (const e of batch.events) {
        if (e.block_time === null) continue;
        if (firstTime === null) firstTime = e.block_time;
        if (e.block_time > nowTime) nowTime = e.block_time;
      }
      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = state.txFeeLamports();
      const marks = new Map<Pubkey, { vq: bigint; vt: bigint; rq: bigint }>();
      for (const m of batch.marks) marks.set(m.mint, { vq: BigInt(m.virtual_quote_reserves), vt: BigInt(m.virtual_token_reserves), rq: BigInt(m.real_quote_reserves) });

      // Learn from fills: count them, open held records on buys, close them on harness closes.
      for (const f of batch.fills) {
        if (f.client_id.startsWith('_')) {
          held.delete(f.mint);
          selling.delete(f.mint);
          probes.delete(f.mint);
          continue;
        }
        if (f.status === 'filled') {
          filled += 1;
          filledCoins.add(f.mint);
        }
        const h = held.get(f.mint);
        if (f.status !== 'rejected' && h !== undefined) h.txPaid += BigInt(f.tx_fee_lamports);
        if (f.side === 'buy' && f.status === 'filled' && h === undefined) {
          held.set(f.mint, {
            openedSlot: f.slot,
            txPaid: BigInt(f.tx_fee_lamports),
            best: 0n,
            devSoldAtOpen: coins.get(f.mint)?.devSold ?? false,
            tookTp1: false,
          });
        }
      }
      for (const mint of [...selling]) if (!hasPendingSell(state, mint)) selling.delete(mint);
      for (const mint of [...held.keys()]) {
        if (!state.positions.has(mint) && !selling.has(mint) && !hasPendingBuy(state, mint)) held.delete(mint);
      }

      // ---- Exits first: every held position is re-priced against its cost. ----
      for (const [mint, pos] of state.positions) {
        if (orders.length >= cap) break;
        if (selling.has(mint)) continue;
        if (probes.has(mint)) continue; // probes sell through their own path below
        const c = coins.get(mint);
        let h = held.get(mint);
        if (h === undefined) {
          h = { openedSlot: state.slot, txPaid: tx, best: 0n, devSoldAtOpen: c?.devSold ?? false, tookTp1: false };
          held.set(mint, h);
        }
        let mk = marks.get(mint);
        if (mk === undefined) {
          const cv = state.curves.get(mint);
          if (cv === undefined) continue;
          mk = { vq: cv.virtual_quote_reserves, vt: cv.virtual_token_reserves, rq: cv.real_quote_reserves };
        }
        const value = sellValue(pos.token_amount, mk.vq, mk.vt) - tx;
        const basis = pos.cost_lamports + h.txPaid;
        if (value > h.best) h.best = value;
        // A proven runner rides: once the reserve is big, tape-noise exits stop applying.
        const riding = P.rideRqLamports > 0 && mk.rq >= BigInt(P.rideRqLamports);
        let exit = false;
        if (basis > 0n) {
          // Partial take-profit at +80%: sell half, then let the rest run with a tighter stop.
          if (!h.tookTp1 && value * BPS >= basis * (BPS + BigInt(P.tp1Bps))) {
            const part = (pos.token_amount * BigInt(P.tp1PartBps)) / BPS;
            if (part > 0n && part < pos.token_amount) {
              orders.push({ side: 'sell', mint, token_amount: part, max_slippage_bps: 10_000 });
              selling.add(mint);
              h.tookTp1 = true;
              h.best = 0n;
              continue;
            }
          }
          if (value * BPS >= basis * (BPS + BigInt(P.tpBps))) exit = true;
          const sl = h.tookTp1 ? BigInt(P.slAfterTp1Bps) : BigInt(P.slBps);
          if (value * BPS <= basis * (BPS - sl)) exit = true;
          if (h.best * BPS >= basis * (BPS + BigInt(P.trailArmBps)) && value * BPS <= h.best * (BPS - BigInt(P.trailBps))) exit = true;
        }
        if (state.slot - h.openedSlot >= P.maxHold) exit = true;
        if (c !== undefined) {
          if (!riding && P.exitOnDevSell && c.devSold && !h.devSoldAtOpen) exit = true;
          if (state.slot - c.lastTradeSlot >= P.staleSlots) exit = true;
          if (!riding && flow(c, state.slot).net < -BigInt(P.exitFlowLamports)) exit = true;
          if (!riding && recentBigSell(c, state.slot) >= BigInt(P.exitBigSellLamports)) exit = true;
        }
        if (!exit) continue;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        selling.add(mint);
        if (c !== undefined) c.done = true;
      }

      // ---- Probe round trips: sell the whole probe as soon as its buy has landed. ----
      for (const [mint, isSelling] of probes) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!hasPendingBuy(state, mint)) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || hasPendingSell(state, mint) || hasPendingBuy(state, mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        if (!isSelling) probes.set(mint, true);
      }

      // ---- Entries and adds. ----
      let free = state.freeCashLamports();
      let open = state.committedPositionCount();
      // Current exposure at cost, for the drawdown guard.
      let exposure = 0n;
      for (const pos of state.positions.values()) exposure += pos.cost_lamports;
      for (const p of state.pending.values()) {
        if (p.order.side === 'buy') exposure += BigInt(p.order.quote_lamports);
      }

      for (const c of coins.values()) {
        if (orders.length >= cap) break;
        if (c.done || c.complete) continue;
        const age = state.slot - c.createSlot;
        const isAdd = c.buysSent > 0;
        if (!isAdd && age > P.maxAge) {
          c.done = true;
          continue;
        }
        if (age < P.minAge) continue;
        if (isAdd) {
          if (c.buysSent > P.maxAdds) continue;
          if (!state.positions.has(c.mint) || selling.has(c.mint) || hasPendingBuy(state, c.mint)) continue;
          if (probes.has(c.mint)) continue;
        } else if (open >= state.hello.caps.max_open_positions) {
          continue;
        }
        const curve = state.curves.get(c.mint);
        if (curve === undefined || curve.complete) continue;
        if (c.devSold && (P.skipDevSold || isAdd)) {
          if (!isAdd) c.done = true;
          continue;
        }
        const vq = curve.virtual_quote_reserves;
        const vt = curve.virtual_token_reserves;
        if (isAdd) {
          // Add only into strength: price stepped up from the last buy, flow still positive.
          if (state.slot - c.lastBuySlot < P.addDelay) continue;
          if (!priceAtLeast(vq, vt, c.lastBuyVq, c.lastBuyVt, BigInt(P.addStepBps))) continue;
          if (flow(c, state.slot).net < BigInt(P.addMinFlowLamports)) continue;
          const room = stake - c.spentSent;
          const want = BigInt(P.addLamports) < room ? BigInt(P.addLamports) : room;
          const maxBuy = state.maxBuyLamports(c.mint);
          let amount = want < maxBuy ? want : maxBuy;
          if (amount > BigInt(P.chunkLamports)) amount = BigInt(P.chunkLamports);
          if (amount < minBuy || free < amount + tx || exposure + amount > BigInt(P.maxExposureLamports)) continue;
          orders.push({ side: 'buy', mint: c.mint, quote_lamports: amount, max_slippage_bps: P.buySlippageBps });
          free -= amount + tx;
          exposure += amount;
          c.buysSent += 1;
          c.spentSent += amount;
          c.lastBuyVq = vq;
          c.lastBuyVt = vt;
          c.lastBuySlot = state.slot;
          continue;
        }
        // Entry filter: young, liquid enough to buy, creator in but not dumping, real buyers.
        const rq = curve.real_quote_reserves;
        if (rq < BigInt(P.minRealSol) || rq > BigInt(P.maxRealSol)) continue;
        if (c.devBuy < BigInt(P.minDevBuy) || c.devBuy > BigInt(P.maxDevBuy)) continue;
        if (c.trades < P.minTrades || c.buyers.size < P.minBuyers) continue;
        if (c.bought > 0n && c.soldByOthers * BPS > c.bought * BigInt(P.maxSellRatioBps)) continue;
        if (c.bigSellBps > BigInt(P.maxBigSellBps)) continue;
        const runup = priceBps(vq, vt, c.vq0, c.vt0);
        if (runup > BigInt(P.maxRunupBps) || runup < BigInt(P.minRunupBps)) continue;
        const fl = flow(c, state.slot);
        if (fl.net < BigInt(P.minFlowLamports) || fl.buyers < P.minRecentBuyers) continue;
        const room = stake - c.spentSent;
        if (room < minBuy) continue;
        const maxBuy = state.maxBuyLamports(c.mint);
        let amount = room < maxBuy ? room : maxBuy;
        if (amount > BigInt(P.chunkLamports)) amount = BigInt(P.chunkLamports);
        if (amount < minBuy) continue;
        if (free < amount + tx || exposure + amount > BigInt(P.maxExposureLamports)) continue;
        orders.push({ side: 'buy', mint: c.mint, quote_lamports: amount, max_slippage_bps: P.buySlippageBps });
        free -= amount + tx;
        exposure += amount;
        c.buysSent += 1;
        c.spentSent += amount;
        c.lastBuyVq = vq;
        c.lastBuyVt = vt;
        c.lastBuySlot = state.slot;
        open += 1;
      }

      // ---- Guardrail pacing: open a probe when fills or coins lag the pace. ----
      if (probes.size < P.maxProbes && open < state.hello.caps.max_open_positions && behindPace()) {
        // A probe needs a reserve big enough that 0.01 SOL fits under the 1% cap with room.
        const minRq = (BigInt(P.probeLamports) * BPS) / BigInt(state.hello.caps.max_order_bps_of_real_reserve);
        for (const c of coins.values()) {
          if (orders.length >= cap || probes.size >= P.maxProbes) break;
          if (c.done || c.complete || probes.has(c.mint)) continue;
          if (held.has(c.mint) || state.positions.has(c.mint) || hasPendingBuy(state, c.mint)) continue;
          if (filledCoins.has(c.mint) && filled < P.targetFills) continue;
          const curve = state.curves.get(c.mint);
          if (curve === undefined || curve.complete) continue;
          if (curve.real_quote_reserves < (minRq * 3n) / 2n) continue;
          if (free < BigInt(P.probeLamports) + 2n * tx) break;
          orders.push({ side: 'buy', mint: c.mint, quote_lamports: BigInt(P.probeLamports), max_slippage_bps: P.buySlippageBps });
          probes.set(c.mint, false);
          free -= BigInt(P.probeLamports) + tx;
          open += 1;
        }
      }
      return orders;
    },
  };
}
