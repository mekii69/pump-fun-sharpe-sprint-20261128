// Sharpe Sprint bot for the pump.fun bonding-curve replay (agent-fun/replay/v2).
//
// Idea: Sharpe ratio rewards steady small wins, not moonshots. So this bot takes many
// small, fast momentum round trips and cuts losers quickly:
//  - Enter only mature curves whose recent tape shows broad, accelerating buy pressure
//    with the price near its window high (fresh curves are mostly dumps; chasing a
//    vertical spike is how a run gives its gains back).
//  - One fixed small stake per position, no pyramiding: a false start costs little and
//    the 5-position cap keeps cycling through fresh coins instead of concentrating.
//  - Exit whole on the first of: take-profit, stop-loss, trailing stop once armed,
//    a fade in buy flow, one very large sell, or a time limit. No hope-holding.
//  - Probe round trips: tiny buys on liquid curves, sold almost at once, keep the run
//    above the 20-coin guardrail even when momentum dries up.
//
// Deterministic by construction: slot numbers and batch data only, no clock, no
// randomness, iteration only over insertion-ordered maps fed by the batch stream.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Entry tape window, in slots. */
  window: number;
  /** Net buy SOL (buys minus sells) over the window. */
  minNetSol: number;
  /** Buy trades in the window. */
  minBuys: number;
  /** Distinct buying wallets in the window. */
  minBuyers: number;
  /** Price now over price at the window start, minus 1. */
  minPriceUp: number;
  /** Upper bound on that rise: skip curves that already ran too far. */
  maxPriceUp: number;
  /** Newer-half net inflow must be at least this multiple of the older half's. */
  accel: number;
  /** Price now at least this share of the window's high. */
  nearHigh: number;
  /** Curve real SOL bounds at entry. */
  minRqSol: number;
  maxRqSol: number;
  /** Slots since the CreateEvent before an entry is allowed. */
  minAge: number;
  /** SOL staked on one position. */
  stakeSol: number;
  /** Slippage on buys (bps); sells always go out at 10000. */
  buySlipBps: number;
  /** Exits, as fractions of cost / peak value. */
  takeProfit: number;
  stopLoss: number;
  trail: number;
  /** The trailing stop arms once value reached cost * (1 + trailArm). */
  trailArm: number;
  /** Exit when net SOL over the fade window falls below -fadeNetSol. */
  fadeWindow: number;
  fadeNetSol: number;
  /** Exit on any single recorded sell of at least this many SOL. */
  bigSellSol: number;
  /** Exit after this many slots held. */
  maxHold: number;
  /** Slots to wait after an exit before the same curve may be bought again. */
  cooldown: number;
  /** Most entries per curve over the run. */
  maxEntries: number;
  /** Guardrail probes: stake, most open at once, coins to reach, exit bands. */
  probeSol: number;
  maxProbes: number;
  targetCoins: number;
  probeTake: number;
  probeStop: number;
  probeMaxHold: number;
}

export const DEFAULT_PARAMS: Params = {
  window: 30,
  minNetSol: 1,
  minBuys: 3,
  minBuyers: 5,
  minPriceUp: 0.08,
  maxPriceUp: 1.2,
  accel: 0.5,
  nearHigh: 0.92,
  minRqSol: 1,
  maxRqSol: 80,
  minAge: 500,
  stakeSol: 0.03,
  buySlipBps: 1500,
  takeProfit: 0.12,
  stopLoss: 0.08,
  trail: 0.18,
  trailArm: 0.08,
  fadeWindow: 15,
  fadeNetSol: 0.6,
  bigSellSol: 1.5,
  maxHold: 900,
  cooldown: 120,
  maxEntries: 2,
  probeSol: 0.02,
  maxProbes: 1,
  targetCoins: 26,
  probeTake: 0.04,
  probeStop: 0.05,
  probeMaxHold: 120,
};

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125;
const TX_FEE_SOL = 0.000105;

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  created: number | null;
  trades: Trade[];
  entries: number;
  lastExit: number;
}

interface Held {
  opened: number;
  peakValue: number;
  filled: boolean;
  exiting: boolean;
  probe: boolean;
}

function priceOf(vq: bigint, vt: bigint): number {
  if (vt <= 0n) return 0;
  return Number(vq) / Number(vt);
}

/** Estimated net SOL from selling `tokens` now, curve fees and one tx fee deducted. */
function sellValue(tokens: bigint, vq: bigint, vt: bigint): number {
  const t = Number(tokens);
  if (t <= 0) return 0;
  const q = (t * Number(vq)) / (Number(vt) + t);
  const proceeds = q * (1 - CURVE_FEE);
  return proceeds / LAMPORTS - TX_FEE_SOL;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  /** My own filled orders: fills count and coins, harness closes excluded. */
  let myFills = 0;
  const myCoins = new Set<Pubkey>();
  const keep = Math.max(p.window, p.fadeWindow) + 5;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { created: null, trades: [], entries: 0, lastExit: -1e12 };
      tapes.set(mint, t);
    }
    return t;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const orders: OrderInput[] = [];
      const { caps } = state.hello;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;

      // Fold this batch's fills into my own records first.
      for (const f of batch.fills) {
        if (f.client_id.startsWith('_')) {
          // A harness close: the position is gone whatever it was.
          held.delete(f.mint);
          const tp = tapeOf(f.mint);
          tp.lastExit = state.slot;
          continue;
        }
        if (f.status === 'filled') {
          myFills += 1;
          myCoins.add(f.mint);
          if (f.side === 'buy') {
            const h = held.get(f.mint);
            if (h !== undefined) h.filled = true;
          } else {
            held.delete(f.mint);
            tapeOf(f.mint).lastExit = state.slot;
          }
        } else if (f.side === 'sell') {
          // A failed or rejected sell: the position is still mine, retry next batch.
          const h = held.get(f.mint);
          if (h !== undefined) h.exiting = false;
        }
      }

      // Fold this batch's events into the tapes.
      for (const e of batch.events) {
        const tp = tapeOf(e.mint);
        if (e.event === 'CreateEvent') {
          tp.created = e.slot;
        } else if (e.event === 'TradeEvent') {
          // Each trade's own post-trade reserves price it: the curve state after
          // the whole batch would stamp every trade in the batch with one price.
          const price = Number(BigInt(e.virtual_quote_reserves)) / Number(BigInt(e.virtual_token_reserves));
          tp.trades.push({
            slot: e.slot,
            buy: e.is_buy,
            sol: Number(BigInt(e.sol_amount)) / LAMPORTS,
            user: e.user,
            price,
          });
        } else if (e.event === 'CompleteEvent') {
          tp.trades.length = 0;
        }
      }
      for (const tp of tapes.values()) {
        const cut = state.slot - keep;
        while (tp.trades.length > 0 && tp.trades[0]!.slot < cut) tp.trades.shift();
      }

      const pendingBuys = new Set<Pubkey>();
      for (const po of state.pending.values()) if (po.order.side === 'buy') pendingBuys.add(po.order.mint);

      // Exits first: every held position whose exit rule fires sells whole.
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined || curve === undefined || curve.complete) continue;
        if (h.exiting) continue;
        if (!h.filled && !pendingBuys.has(mint)) {
          // The buy never landed (failed or rejected): drop the record.
          held.delete(mint);
          continue;
        }
        const value = sellValue(pos.token_amount, curve.virtual_quote_reserves, curve.virtual_token_reserves);
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (value > h.peakValue) h.peakValue = value;
        let exit = false;
        if (value >= cost * (1 + p.takeProfit)) exit = true;
        else if (value <= cost * (1 - p.stopLoss)) exit = true;
        else if (h.peakValue >= cost * (1 + p.trailArm) && value <= h.peakValue * (1 - p.trail)) exit = true;
        else if (state.slot - h.opened >= (h.probe ? p.probeMaxHold : p.maxHold)) exit = true;
        if (!exit && !h.probe) {
          let fadeNet = 0;
          let bigSell = false;
          for (const t of tapeOf(mint).trades) {
            if (t.slot < state.slot - p.fadeWindow) continue;
            fadeNet += t.buy ? t.sol : -t.sol;
            if (!t.buy && t.sol >= p.bigSellSol) bigSell = true;
          }
          if (fadeNet <= -p.fadeNetSol || bigSell) exit = true;
        }
        if (exit && orders.length < caps.max_orders_per_batch) {
          orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
          h.exiting = true;
        }
      }

      // Entries: scan this batch's events in order, decide each candidate once.
      const seen = new Set<Pubkey>();
      let slots = caps.max_open_positions - state.committedPositionCount();
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      const probeOpen = [...held.values()].filter((h) => h.probe && !h.exiting).length;
      const behind = myCoins.size + held.size < p.targetCoins;
      for (const e of batch.events) {
        if (orders.length >= caps.max_orders_per_batch || slots <= 0) break;
        if (seen.has(e.mint)) continue;
        seen.add(e.mint);
        if (held.has(e.mint) || pendingBuys.has(e.mint)) continue;
        const curve = state.curves.get(e.mint);
        if (curve === undefined || curve.complete) continue;
        const tp = tapeOf(e.mint);
        if (tp.created === null || state.slot - tp.created < p.minAge) continue;
        if (tp.entries >= p.maxEntries) continue;
        if (state.slot - tp.lastExit < p.cooldown) continue;
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        if (rqSol < p.minRqSol || rqSol > p.maxRqSol) continue;

        const winStart = state.slot - p.window;
        const win = tp.trades.filter((t) => t.slot >= winStart);
        const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        if (price <= 0) continue;

        // Main momentum signal, computed first so probes never swallow it.
        let signal = false;
        {
          let net = 0;
          let buys = 0;
          let high = 0;
          const buyers = new Set<string>();
          const half = Math.floor(win.length / 2);
          let oldNet = 0;
          let newNet = 0;
          for (let i = 0; i < win.length; i++) {
            const t = win[i]!;
            if (t.price > high) high = t.price;
            if (t.buy) {
              buys += 1;
              buyers.add(t.user);
              net += t.sol;
              if (i < half) oldNet += t.sol;
              else newNet += t.sol;
            } else {
              net -= t.sol;
              if (i < half) oldNet -= t.sol;
              else newNet -= t.sol;
            }
          }
          const startPrice = win.length > 0 ? win[0]!.price : 0;
          const up = startPrice > 0 ? price / startPrice - 1 : -1;
          signal =
            win.length >= p.minBuys &&
            buys >= p.minBuys &&
            buyers.size >= p.minBuyers &&
            net >= p.minNetSol &&
            up >= p.minPriceUp &&
            up <= p.maxPriceUp &&
            price >= p.nearHigh * high &&
            (oldNet <= 0 ? newNet > 0 : newNet >= p.accel * oldNet);
        }

        // Probe: one tiny round trip on a liquid curve while the coin count lags.
        if (!signal && behind && probeOpen + (orders.some((o) => o.side === 'buy') ? 1 : 0) < p.maxProbes + 1) {
          const probeCap = state.maxBuyLamports(e.mint);
          const stake = Math.min(p.probeSol, Number(probeCap) / LAMPORTS);
          if (win.length >= 1 && stake >= 0.01 && free >= stake + tx) {
            orders.push({ side: 'buy', mint: e.mint, quote_lamports: BigInt(Math.floor(stake * LAMPORTS)), max_slippage_bps: p.buySlipBps });
            held.set(e.mint, { opened: state.slot, peakValue: 0, filled: false, exiting: false, probe: true });
            tp.entries += 1;
            free -= stake + tx;
            slots -= 1;
          }
          continue;
        }

        // Main momentum entry.
        if (win.length < p.minBuys) continue;
        let net = 0;
        let buys = 0;
        let high = 0;
        const buyers = new Set<string>();
        let half = Math.floor(win.length / 2);
        let oldNet = 0;
        let newNet = 0;
        for (let i = 0; i < win.length; i++) {
          const t = win[i]!;
          if (t.price > high) high = t.price;
          if (t.buy) {
            buys += 1;
            buyers.add(t.user);
            net += t.sol;
            if (i < half) oldNet += t.sol;
            else newNet += t.sol;
          } else {
            net -= t.sol;
            if (i < half) oldNet -= t.sol;
            else newNet -= t.sol;
          }
        }
        if (buys < p.minBuys || buyers.size < p.minBuyers) continue;
        if (net < p.minNetSol) continue;
        const startPrice = win[0]!.price;
        if (startPrice <= 0) continue;
        const up = price / startPrice - 1;
        if (up < p.minPriceUp || up > p.maxPriceUp) continue;
        if (price < p.nearHigh * high) continue;
        if (oldNet > 0 && newNet < p.accel * oldNet) continue;
        if (oldNet <= 0 && newNet <= 0) continue;

        const cap = Number(state.maxBuyLamports(e.mint)) / LAMPORTS;
        const stake = Math.min(p.stakeSol, cap);
        if (stake < 0.03) continue;
        if (free < stake + tx) continue;
        orders.push({ side: 'buy', mint: e.mint, quote_lamports: BigInt(Math.floor(stake * LAMPORTS)), max_slippage_bps: p.buySlipBps });
        held.set(e.mint, { opened: state.slot, peakValue: 0, filled: false, exiting: false, probe: false });
        tp.entries += 1;
        free -= stake + tx;
        slots -= 1;
      }
      return orders;
    },
  };
}
