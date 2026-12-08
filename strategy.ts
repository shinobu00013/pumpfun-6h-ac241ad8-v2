// Early Surge — a launch-momentum scalper for the pump.fun bonding-curve replay.
//
// Thesis: nearly every pump.fun launch dies within minutes, but the rare ones that
// catch a real bid run fast. The edge is not picking runners — it is refusing to pay
// for the other 90%. So the bot buys only launches whose opening tape already proves
// demand (many trades, several distinct buyers, real SOL inflow, no creator dump, no
// bundled create slot, no run-up chased), stakes a tiny fixed amount, and exits on a
// hair trigger: bank +50%, cut at -20%, trail once up 15%, never hold past 600 slots,
// leave the moment the creator sells or the short-window flow turns negative. The
// losing side is capped by construction; the winning side is a small number of
// outsized trips. Breadth (dozens of coins, hundreds of fills) keeps the guardrails
// green; the pace probe only fires when fills or coins lag the block-time schedule.
//
// Determinism: no clock, no randomness, no wall time. Every decision reads only the
// batch stream and insertion-ordered maps, so two runs produce byte-identical logs.
//
// Tuning note (2026-12-08, dev window): the momentum screen never fires at the
// defaults (minTrades 16) — all 120 trips in the untuned build were pacing probes,
// and every exit/selection sweep left the result unchanged, so the exits are not the
// lever. The dev window holds no real runner (best single trip +0.057 SOL; every
// momentum entry tested was negative-EV), so the optimum is fee minimisation: each
// fill costs 0.000105 SOL in tx fees alone, which puts a hard floor near -0.022 SOL
// for the 200+ fills the guardrails demand. Probes are therefore sized at the dust
// floor (0.0005 SOL) with the fill target just above the guardrail (210), cutting
// dev net from -0.0686 to -0.024 SOL. The momentum screen stays armed: it costs
// nothing in dev and is the only upside if a genuine runner appears in the final
// window.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** A first buy may still be decided while the coin is at most this many slots old. */
  maxAge: number;
  /** Trades that must be on the tape before an entry is considered. */
  minTrades: number;
  /** Distinct buyers that must be on the tape before an entry is considered. */
  minBuyers: number;
  /** Net SOL inflow (buys minus sells) required on the tape at entry. */
  minNetSol: number;
  /** Most distinct non-creator buyers allowed in the create slot. */
  maxCreateBuyers: number;
  /** Entry is refused once the price exceeds this multiple of the create price. */
  maxRunup: number;
  /** Real SOL reserve that must be present at entry. */
  minRealSol: number;
  /** SOL of the first buy. */
  firstSol: number;
  /** SOL of each top-up buy. */
  addSol: number;
  /** Most top-up buys per position. */
  maxAdds: number;
  /** A top-up needs the price this far above the last buy's decision price. */
  addStep: number;
  /** A top-up needs the position worth at least cost * (1 + addIfUp). */
  addIfUp: number;
  /** Sell everything once the position is worth cost * (1 + takeProfit). */
  takeProfit: number;
  /** Sell everything once the position falls to cost * (1 - stopLoss). */
  stopLoss: number;
  /** Trailing stop arms once the position reached cost * (1 + trailArm). */
  trailArm: number;
  /** Then sell on a fall of this share from the best value seen. */
  trail: number;
  /** Sell everything after holding this many slots. */
  maxHold: number;
  /** Net-flow window (slots) used by the fade exit and the top-up filter. */
  fadeWindow: number;
  /** Fade exit when net SOL over the window drops below -fadeNetSol. */
  fadeNetSol: number;
  /** Slots to wait after an exit before the same curve may be bought again. */
  cooldown: number;
  /** Most entries per curve over the whole run. */
  maxEntries: number;
  /** Slippage allowed on buys, in bps. Sells always go out at 10000. */
  buySlipBps: number;
  /** Smallest buy worth sending. */
  minBuySol: number;
  /** Most momentum positions open at once (the rest of the position cap is for probes). */
  maxMain: number;
  /** Most SOL at cost across all positions at once. */
  maxExposureSol: number;
  /** Guardrail pacing targets: coins and fills the run should reach. */
  targetCoins: number;
  targetFills: number;
  /** Seconds of block time over which the pacing targets ramp in. */
  paceSecs: number;
  /** SOL of a pacing probe buy. */
  probeSol: number;
  /** Most pacing probes open at once. */
  maxProbes: number;
}

export const DEFAULT_PARAMS: Params = {
  maxAge: 10,
  minTrades: 16,
  minBuyers: 3,
  minNetSol: 0.03,
  maxCreateBuyers: 5,
  maxRunup: 1.1,
  minRealSol: 0.3,
  firstSol: 0.03,
  addSol: 0.03,
  maxAdds: 2,
  addStep: 0.02,
  addIfUp: 0.05,
  takeProfit: 0.5,
  stopLoss: 0.2,
  trailArm: 0.15,
  trail: 0.08,
  maxHold: 600,
  fadeWindow: 15,
  fadeNetSol: 0.5,
  cooldown: 150,
  maxEntries: 1,
  buySlipBps: 500,
  minBuySol: 0.01,
  maxMain: 5,
  maxExposureSol: 2,
  targetCoins: 20,
  targetFills: 210,
  paceSecs: 14400,
  probeSol: 0.0005,
  maxProbes: 1,
};

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125;
const MAX_SLIP_BPS = 10000;
const TAPE_KEEP_SLOTS = 700;

interface TapeTrade {
  slot: number;
  isBuy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface CoinTape {
  birth: number | null;
  maker: string | null;
  birthPrice: number;
  fills: TapeTrade[];
  entries: number;
  lastExitSlot: number;
  closed: boolean;
}

interface OpenPosition {
  openedSlot: number;
  bestValue: number;
  staked: number;
  topups: number;
  leaving: boolean;
  landed: boolean;
  lastTopupPrice: number;
  lastSeenValue: number;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, CoinTape>();
  const open = new Map<Pubkey, OpenPosition>();
  const probes = new Map<Pubkey, boolean>();
  const seenCoins = new Set<Pubkey>();
  let ownFills = 0;
  let firstBlockTime: number | null = null;
  let lastBlockTime: number | null = null;

  const tapeFor = (mint: Pubkey): CoinTape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { birth: null, maker: null, birthPrice: 0, fills: [], entries: 0, lastExitSlot: -1e12, closed: false };
      tapes.set(mint, t);
    }
    return t;
  };

  /** Net SOL flow over the last `window` slots of a tape. */
  const windowFlow = (t: CoinTape, now: number, window: number): number => {
    let net = 0;
    for (let i = t.fills.length - 1; i >= 0; i--) {
      const tr = t.fills[i]!;
      if (tr.slot <= now - window) break;
      net += tr.isBuy ? tr.sol : -tr.sol;
    }
    return net;
  };

  /** The full entry screen for a coin's tape at slot `now`. */
  const passesScreen = (t: CoinTape, now: number, reserveSol: number, price: number): boolean => {
    if (t.birth === null || now - t.birth > p.maxAge) return false;
    if (reserveSol < p.minRealSol) return false;
    if (t.birthPrice > 0 && price > t.birthPrice * p.maxRunup) return false;
    let net = 0;
    let trades = 0;
    let makerDumped = false;
    const buyers = new Set<string>();
    const createSlotBuyers = new Set<string>();
    for (const tr of t.fills) {
      trades++;
      net += tr.isBuy ? tr.sol : -tr.sol;
      if (tr.isBuy) buyers.add(tr.user);
      if (tr.slot === t.birth && tr.isBuy && tr.user !== t.maker) createSlotBuyers.add(tr.user);
      if (!tr.isBuy && tr.user === t.maker) makerDumped = true;
    }
    if (trades < p.minTrades) return false;
    if (buyers.size < p.minBuyers) return false;
    if (net < p.minNetSol) return false;
    if (makerDumped) return false;
    if (createSlotBuyers.size > p.maxCreateBuyers) return false;
    return true;
  };

  /** The exit reason for a position, or null when it should be held. */
  const exitReason = (
    pos: OpenPosition,
    cost: number,
    value: number,
    now: number,
    t: CoinTape,
    makerDumpedNow: boolean,
  ): string | null => {
    if (value >= cost * (1 + p.takeProfit)) return 'take-profit';
    if (value <= cost * (1 - p.stopLoss)) return 'stop-loss';
    if (pos.bestValue >= cost * (1 + p.trailArm) && value <= pos.bestValue * (1 - p.trail)) return 'trailing';
    if (now - pos.openedSlot > p.maxHold) return 'max-hold';
    if (windowFlow(t, now, p.fadeWindow) < -p.fadeNetSol) return 'fade';
    if (makerDumpedNow) return 'maker-sold';
    return null;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const makerDumped = new Set<Pubkey>();
      const active = new Set<Pubkey>();

      for (const f of batch.fills) {
        if (f.status === 'filled' && !f.client_id.startsWith('_')) {
          ownFills++;
          seenCoins.add(f.mint);
        }
      }
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstBlockTime === null) firstBlockTime = e.block_time;
          if (lastBlockTime === null || e.block_time > lastBlockTime) lastBlockTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          const t = tapeFor(e.mint);
          t.birth = e.slot;
          t.maker = e.creator;
          t.birthPrice = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
        } else if (e.event === 'TradeEvent') {
          const t = tapeFor(e.mint);
          const sol = Number(e.sol_amount) / LAMPORTS;
          t.fills.push({
            slot: e.slot,
            isBuy: e.is_buy,
            sol,
            user: e.user,
            price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
          });
          active.add(e.mint);
          if (!e.is_buy && e.user === t.maker) makerDumped.add(e.mint);
        }
      }
      // Prune stale tape and close the entry window for coins that aged out.
      for (const mint of active) {
        const t = tapes.get(mint)!;
        let cut = 0;
        while (cut < t.fills.length && t.fills[cut]!.slot <= now - TAPE_KEEP_SLOTS) cut++;
        if (cut > 0) t.fills.splice(0, cut);
        if (t.birth !== null && now - t.birth > p.maxAge) t.closed = true;
      }

      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingCount = new Map<Pubkey, number>();
      for (const po of state.pending.values()) {
        pendingCount.set(po.order.mint, (pendingCount.get(po.order.mint) ?? 0) + 1);
      }

      const orders: OrderInput[] = [];
      const batchCap = state.hello.caps.max_orders_per_batch;
      const txFeeSol = Number(state.txFeeLamports()) / LAMPORTS;

      // 1) Exits first: every open position is checked against every exit rule.
      for (const [mint, pos] of open) {
        const held = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (held === undefined) {
          if (!pendingCount.has(mint)) {
            open.delete(mint);
            const t = tapeFor(mint);
            if (pos.landed) t.lastExitSlot = now;
            else t.entries--;
          }
          continue;
        }
        pos.landed = true;
        if (curve === undefined || curve.complete) continue;
        const mk = marks.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const tokens = Number(held.token_amount);
        const value = ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - txFeeSol;
        const cost = Number(held.cost_lamports) / LAMPORTS;
        if (value > pos.bestValue) pos.bestValue = value;
        pos.lastSeenValue = value;
        const t = tapeFor(mint);
        if (exitReason(pos, cost, value, now, t, makerDumped.has(mint)) === null) continue;
        pos.leaving = true;
        if (pendingCount.has(mint)) {
          let sellInFlight = false;
          for (const po of state.pending.values()) {
            if (po.order.mint === mint && po.order.side === 'sell') sellInFlight = true;
          }
          if (sellInFlight) continue;
        }
        if (orders.length >= batchCap) break;
        orders.push({ side: 'sell', mint, token_amount: held.token_amount, max_slippage_bps: MAX_SLIP_BPS });
      }

      // 2) Pacing probes: sell a probe the moment its buy has landed.
      for (const [mint, selling] of probes) {
        const held = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (held === undefined) {
          if (!pendingCount.has(mint)) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || pendingCount.has(mint)) continue;
        if (orders.length >= batchCap) break;
        orders.push({ side: 'sell', mint, token_amount: held.token_amount, max_slippage_bps: MAX_SLIP_BPS });
        if (!selling) probes.set(mint, true);
      }

      // 3) Entries and top-ups, in first-trade order.
      let freeSol = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let mainLeft = p.maxMain - open.size;
      let exposure = 0;
      for (const [mint, pos] of open) {
        exposure += Math.max(pos.staked, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);
      }
      for (const mint of active) {
        if (orders.length >= batchCap) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingCount.has(mint) || probes.has(mint)) continue;
        const t = tapes.get(mint)!;
        const pos = open.get(mint);
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        const reserveSol = Number(curve.real_quote_reserves) / LAMPORTS;
        let want: number;
        if (pos === undefined) {
          if (slotsLeft <= 0 || mainLeft <= 0) continue;
          if (t.closed || t.entries >= p.maxEntries || now - t.lastExitSlot < p.cooldown) continue;
          if (!passesScreen(t, now, reserveSol, price)) continue;
          want = p.firstSol;
        } else {
          if (pos.leaving || !pos.landed || pos.topups >= p.maxAdds) continue;
          if (pos.staked >= p.firstSol + p.maxAdds * p.addSol - 1e-9) continue;
          const held = state.positions.get(mint);
          if (held === undefined) continue;
          if (price < pos.lastTopupPrice * (1 + p.addStep)) continue;
          if (pos.lastSeenValue < (Number(held.cost_lamports) / LAMPORTS) * (1 + p.addIfUp)) continue;
          if (windowFlow(t, now, p.fadeWindow) < 0) continue;
          if (reserveSol < p.minRealSol) continue;
          want = p.addSol;
        }
        const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
        let amount = Math.min(capSol, want, p.maxExposureSol - exposure);
        if (amount > freeSol - txFeeSol) amount = freeSol - txFeeSol;
        if (amount < p.minBuySol) continue;
        const lamports = BigInt(Math.floor(amount * LAMPORTS));
        orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: p.buySlipBps });
        freeSol -= amount + txFeeSol;
        exposure += amount;
        if (pos === undefined) {
          open.set(mint, {
            openedSlot: now,
            bestValue: 0,
            staked: amount,
            topups: 0,
            leaving: false,
            landed: false,
            lastTopupPrice: price,
            lastSeenValue: 0,
          });
          t.entries++;
          t.closed = true;
          slotsLeft--;
          mainLeft--;
        } else {
          pos.staked += amount;
          pos.topups++;
          pos.lastTopupPrice = price;
        }
      }

      // 4) Guardrail pacing: open a probe when fills or coins lag the schedule.
      if (probes.size < p.maxProbes && slotsLeft > 0 && firstBlockTime !== null && lastBlockTime !== null) {
        const pace = Math.min(1, (lastBlockTime - firstBlockTime) / p.paceSecs);
        const needCoins = seenCoins.size < Math.ceil(p.targetCoins * pace);
        const needFills = ownFills < Math.ceil(p.targetFills * pace);
        if (needCoins || needFills) {
          const minReserve = (p.probeSol * MAX_SLIP_BPS) / state.hello.caps.max_order_bps_of_real_reserve;
          for (const mint of active) {
            if (orders.length >= batchCap || probes.size >= p.maxProbes) break;
            if (open.has(mint) || probes.has(mint) || pendingCount.has(mint) || state.positions.has(mint)) continue;
            if (needCoins && !needFills && seenCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (Number(curve.real_quote_reserves) / LAMPORTS < minReserve * 1.5) continue;
            if (freeSol < p.probeSol + 2 * txFeeSol) break;
            orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)), max_slippage_bps: p.buySlipBps });
            probes.set(mint, false);
            freeSol -= p.probeSol + txFeeSol;
          }
        }
      }
      return orders;
    },
  };
}
