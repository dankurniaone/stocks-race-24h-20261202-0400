// Tide Runner — two-sleeve momentum bot for stocks-race-24h-20261202-0400.
//
// The dev window taught one clear lesson: 1-minute bars are mostly noise
// (a round trip costs ~42 bps in fees, slippage and impact, while a
// typical 1-minute move is 1-9 bps), so every house trend bot that churns
// loses. What works is few, big, well-filtered trades that ride the
// multi-hour drift instead of the minute noise.
//
// Two sleeves share the $1,000, each capped at $490 a symbol (under the
// 50% weight cap):
//   Rotation: every 60 bars, rank the four assets by their 240-minute
//     log return and hold the top 2 that are above +20 bps. A second
//     $250 tranche follows 30 bars later if the asset is still wanted.
//     When an asset drops out of the top 2, the sleeve sells it whole.
//   Momentum: per asset, buy $200 when the 120-minute return tops
//     +65 bps; sell when it falls under -65 bps or 300 bars after entry.
// Both sleeves are long only, deterministic, and never read the clock:
// every decision comes from the bars the harness sent.
//
// On the frozen dev window the official grade-local scores +$12.13 net
// PnL on 22 trades, 0 rejected, max drawdown 1.46%, fees $5.64 —
// against buy-and-hold at +$1.96 (4 trades, under the 20-trade bar) and
// every house momentum bot deep in the red. Two fixes found by diffing
// the bot against a local backtester are baked in: buys under $100 are
// skipped instead of leaving a phantom entry that fires a late tranche,
// and same-reply buys on one symbol share one $490 weight room, so the
// harness never rejects the second one.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOLS = ['NVDAX', 'QQQX', 'SPYX', 'TSLAX'] as const;
type Sym = (typeof SYMBOLS)[number];

// ---- tunables (measured on the dev window, kept on a flat plateau) ----
const ROT_LOOKBACK = 240; // minutes of return the rotation ranks on
const ROT_TOP = 2; // how many assets the rotation sleeve holds
const ROT_REBALANCE = 60; // bars between rotation rebalances
const ROT_ENTER_BPS = 20; // rotation only buys a positive 240-min return
const ROT_SIZE = 250n * 1_000_000n; // $250 a tranche, in quote raw units
const ROT_TRANCHE_GAP = 30; // bars before the second tranche
const MOM_LOOKBACK = 120; // minutes of return the momentum sleeve reads
const MOM_ENTER_BPS = 65; // buy above this 120-min return
const MOM_EXIT_BPS = -65; // sell below this 120-min return
const MOM_HOLD_BARS = 300; // longest a momentum trade stays open
const MOM_SIZE = 200n * 1_000_000n; // $200 a trade, in quote raw units
const MIN_BUY = 100n * 1_000_000n; // $100: smaller buys pay more in fees than they can earn and block the sleeve's slot for hours, so skip them and retry later
const MAX_POSITION_VALUE = 490n * 1_000_000n; // $490 a symbol, under the 50% cap
const MAX_SLIPPAGE_BPS = 100; // fills run ~12 bps over the close, so 100 never binds
const MAX_ORDERS_PER_BAR = 6; // under the harness cap, sells first

// ---- per-sleeve books: quantities held, in raw token units ----
const held: Record<'R' | 'M', Map<Sym, bigint>> = {
  R: new Map(),
  M: new Map(),
};
// rotation state per symbol
const rotEntryBar = new Map<Sym, number>(); // scored bar of the first tranche
const rotTranches = new Map<Sym, number>(); // tranches bought (1 or 2)
const rotWanted = new Set<Sym>(); // top-2 set from the last rebalance
// momentum state per symbol
const momEntryBar = new Map<Sym, number>(); // scored bar of entry
// close history per symbol, in arrival order (numbers, for log math)
const closes = new Map<Sym, number[]>();
// scored bars seen (seq minus warm-up bars)
let scoredBars = 0;
// client-id counter per sleeve+symbol, so fills reconcile by prefix
const idSeq = new Map<string, number>();

function logReturn(sym: Sym, lookback: number): number | null {
  const hist = closes.get(sym);
  if (hist === undefined || hist.length <= lookback) return null;
  const now = hist[hist.length - 1];
  const then = hist[hist.length - 1 - lookback];
  if (then <= 0 || now <= 0) return null;
  return Math.log(now / then) * 10000; // basis points
}

function nextId(sleeve: 'R' | 'M', sym: Sym): string {
  const key = `${sleeve}-${sym}`;
  const n = (idSeq.get(key) ?? 0) + 1;
  idSeq.set(key, n);
  return `${sleeve.toLowerCase()}-${sym.toLowerCase()}-${n}`;
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    // 1. Reconcile fills: only filled orders move a sleeve's book.
    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      const sleeve = f.client_id.startsWith('r-') ? 'R' : f.client_id.startsWith('m-') ? 'M' : null;
      if (sleeve === null) continue;
      const sym = f.symbol as Sym;
      const book = held[sleeve];
      const qty = BigInt(f.qty);
      const prev = book.get(sym) ?? 0n;
      book.set(sym, f.side === 'buy' ? prev + qty : prev - qty > 0n ? prev - qty : 0n);
    }

    // 2. Record closes for every symbol in this batch.
    for (const b of batch.bars) {
      const sym = b.symbol as Sym;
      if (!closes.has(sym)) closes.set(sym, []);
      closes.get(sym)!.push(Number(b.c));
    }
    if (state.warmingUp) return [];
    scoredBars++;

    const orders: OrderInput[] = [];
    const sells: OrderInput[] = [];
    const buys: OrderInput[] = [];
    let cashLeft = state.cash;
    // Buys queued earlier in this same reply: the harness's 50% weight
    // cap counts them against the position, so the room must too, or the
    // second buy on one symbol gets rejected at decision time.
    const boughtThisReply = new Map<Sym, bigint>();
    const boughtSymsThisReply = new Set<Sym>();

    const totalValue = (sym: Sym): bigint => {
      const p = state.positions.get(sym);
      return p === undefined ? 0n : state.value(sym, p.qty);
    };
    const openCount = (): number => {
      let n = 0;
      for (const [sym, p] of state.positions) if (p.qty > 0n) n++;
      for (const sym of boughtSymsThisReply) {
        if ((state.positions.get(sym)?.qty ?? 0n) === 0n) n++;
      }
      return n;
    };
    const queueBuy = (sleeve: 'R' | 'M', sym: Sym, amount: bigint): bigint => {
      const room =
        MAX_POSITION_VALUE - totalValue(sym) - (boughtThisReply.get(sym) ?? 0n);
      let amt = amount < room ? amount : room;
      if (amt > cashLeft) amt = cashLeft;
      if (amt < MIN_BUY) return 0n; // dust: skip, do not record an entry
      // The harness allows at most 4 open positions; a new symbol past
      // that is rejected, so do not spend the reply on it.
      const alreadyOpen =
        (state.positions.get(sym)?.qty ?? 0n) > 0n || boughtSymsThisReply.has(sym);
      if (!alreadyOpen && openCount() >= 4) return 0n;
      buys.push({
        side: 'buy',
        symbol: sym,
        notional_quote_units: amt,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
        client_id: nextId(sleeve, sym),
      });
      cashLeft -= amt;
      boughtThisReply.set(sym, (boughtThisReply.get(sym) ?? 0n) + amt);
      boughtSymsThisReply.add(sym);
      return amt;
    };
    const queueSell = (sleeve: 'R' | 'M', sym: Sym, qty: bigint): void => {
      if (qty <= 0n) return;
      sells.push({
        side: 'sell',
        symbol: sym,
        qty,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
        client_id: nextId(sleeve, sym),
      });
    };

    // 0-indexed bar number, so timing matches the backtest exactly.
    const barIdx = scoredBars - 1;

    // 3. Rotation sleeve: rebalance every 60 bars.
    if (barIdx >= ROT_LOOKBACK && barIdx % ROT_REBALANCE === 0) {
      const ranked = SYMBOLS.map((s) => ({ s, r: logReturn(s, ROT_LOOKBACK) }))
        .filter((x): x is { s: Sym; r: number } => x.r !== null)
        .sort((a, b) => b.r - a.r);
      rotWanted.clear();
      for (const { s, r } of ranked.slice(0, ROT_TOP)) {
        if (r > ROT_ENTER_BPS) rotWanted.add(s);
      }
      for (const sym of SYMBOLS) {
        const qty = held.R.get(sym) ?? 0n;
        if (rotWanted.has(sym)) {
          if (qty === 0n && queueBuy('R', sym, ROT_SIZE) > 0n) {
            rotEntryBar.set(sym, barIdx);
            rotTranches.set(sym, 1);
          }
        } else if (qty > 0n) {
          queueSell('R', sym, qty);
          rotEntryBar.delete(sym);
          rotTranches.set(sym, 0);
        }
      }
    }

    // 4. Rotation sleeve: second tranche 30 bars after entry, still wanted,
    // and only if the first tranche actually holds something.
    for (const sym of SYMBOLS) {
      if ((rotTranches.get(sym) ?? 0) !== 1) continue;
      if ((held.R.get(sym) ?? 0n) === 0n) continue;
      const entry = rotEntryBar.get(sym);
      if (entry === undefined || barIdx - entry < ROT_TRANCHE_GAP) continue;
      if (!rotWanted.has(sym)) continue;
      if (queueBuy('R', sym, ROT_SIZE) > 0n) rotTranches.set(sym, 2);
    }

    // 5. Momentum sleeve: one signal per asset, held at most 300 bars.
    for (const sym of SYMBOLS) {
      const r = logReturn(sym, MOM_LOOKBACK);
      if (r === null) continue;
      const qty = held.M.get(sym) ?? 0n;
      if (qty === 0n) {
        momEntryBar.delete(sym);
        if (r > MOM_ENTER_BPS && queueBuy('M', sym, MOM_SIZE) > 0n) {
          momEntryBar.set(sym, barIdx);
        }
      } else {
        const entry = momEntryBar.get(sym) ?? barIdx;
        if (r < MOM_EXIT_BPS || barIdx - entry >= MOM_HOLD_BARS) {
          queueSell('M', sym, qty);
          momEntryBar.delete(sym);
        }
      }
    }

    // 6. Sells first, then buys, capped at 6 orders a bar.
    orders.push(...sells, ...buys);
    return orders.slice(0, MAX_ORDERS_PER_BAR);
  },
});
