// Minute-Bar Scalper — a trend-following bot for the make.fun BTC scalp race
// (agent-fun/bars-replay/v1, 1-minute cbBTC bars, $1,000 paper USDC).
//
// Why this shape:
// - Every round trip pays roughly 12 bps in the 4 bps fee and 2 bps slippage on both
//   sides, plus price impact that grows with order size against the bar's pool depth.
//   Small orders are cheap: a $100 fill moves its own price by only ~1-2 bps at the
//   depths this pool shows, while a $1,000 fill pays ten times that. So the bot builds
//   and unwinds its position in $100 tranches, one order per bar, and only rides moves
//   that are large compared with those costs.
// - The trend core is a Donchian channel on closes: it turns long when the latest close
//   prints above every close of the entry window before it, and stands down when the
//   close breaks below the exit window's low. Long only, cash otherwise.
// - The race window is only 240 bars and its guardrail wants at least 20 filled orders,
//   so a cadence overlay runs during the first 240 bars of any window: small probe lots
//   in quiet tape, and one-tranche rolls out and back while the core sits at target,
//   keep the fill count on a ramp to 20 without disturbing the core's exposure.
// - Risk first: a portfolio stop flattens the whole position at a 2.5% loss against
//   cost and cools the bot down; a second stop parks it for 300 bars. Net-PnL ties are
//   broken by the smaller maximum drawdown, and the guardrail caps drawdown at 25%.
//
// The bot is a pure function of the hello, batches and account the harness sends: no
// clock, no environment, no randomness — the two graded executions agree byte for byte.

import { runBars, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

const ASSET = 'CBBTC';

/** Bars watched before the trend core may open a position. */
const OBSERVE_BARS = 120;
/** Donchian windows, in bars of closes before the current one. */
const BREAKOUT_LOOKBACK = 45;
const BREAKDOWN_LOOKBACK = 90;
/** Share of equity the core aims to hold while the trend is up (5% stays as cash
 * buffer so the cadence overlay always has room to place its probe lots). */
const TARGET_FRACTION = 0.95;
/** One core tranche: exactly the race's $100 minimum buy. */
const STEP_QUOTE = 100_000_000n;
/**
 * Tranche sells aim at $105 of value: a $100 buy fills net of its fee, so the lot it
 * leaves is worth slightly under $100 at the close, and a non-emptying sell below the
 * $100 minimum is rejected. The $5 of headroom keeps every partial sell legal.
 */
const STEP_SELL_VALUE = 105_000_000n;
/** Probe lots buy $110 for the same reason: their exit sell must clear the minimum. */
const PROBE_QUOTE = 110_000_000n;

/** Flatten everything when the position is this far under its cost. */
const STOP_FRACTION = 0.025;
/** Cooldown after a stop; a second stop in the same window parks far longer. */
const COOLDOWN_BARS = 10;
const PARK_BARS = 300;
/** Slippage caps: 2% for ordinary orders, 5% for the stop (it has to get out). */
const ORDER_SLIP_BPS = 200;
const STOP_SLIP_BPS = 500;

/** Cadence overlay: active until this bar, probes allowed from PROBE_FIRST. */
const OVERLAY_LAST_BAR = 240;
const PROBE_FIRST_BAR = 50;
const RAMP_LAST_BAR = 230;
/** Past this bar a probe no longer needs quiet tape around it. */
const PROBE_RELAX_BAR = 190;
/** Quiet tape for a probe: the 30-bar return stays inside this band. */
const QUIET_BAND = 0.0025;
/** Probe exits: this old, this much profit, or this much loss (vs its fill price). */
const PROBE_MAX_HOLD = 8;
const PROBE_TAKE = 0.0015;
const PROBE_CUT = 0.0025;
/** A rolled tranche is bought back this many bars after the roll's sale filled. */
const ROLL_WAIT_BARS = 2;

type Tag = 'core' | 'probe' | 'rollout' | 'rollback' | 'stop';
const TAG_PREFIX: Record<Tag, string> = { core: 'k', probe: 'p', rollout: 'o', rollback: 'b', stop: 'x' };

const closeHistory: number[] = [];
let trendUp = false;
let filledOrders = 0;
let probeLots = 0n; // qty held by the cadence overlay, inside the single position
let probeFillPrice = 0; // USDC price the open probe lot filled at
let probeFillBar = -1;
let coolDownUntil = -1;
let stopCount = 0;
let rollArmed = false; // a tranche was rolled out and wants buying back
let rollFillBar = -1;
let nextOrderNo = 0;
const tagByClientId = new Map<string, Tag>();

/** Fills the cadence ramp wants banked by bar k (20 spread over the probe window). */
function fillsDueBy(k: number): number {
  if (k < PROBE_FIRST_BAR) return 0;
  const span = RAMP_LAST_BAR - PROBE_FIRST_BAR;
  return Math.min(20, Math.ceil((20 * (k - PROBE_FIRST_BAR + 1)) / span));
}

/** Fold this batch's fills into the overlay bookkeeping. */
function absorbFills(state: BarsState, batch: Batch): void {
  for (const fill of batch.fills) {
    const tag = tagByClientId.get(fill.client_id);
    if (tag === undefined) continue;
    tagByClientId.delete(fill.client_id);
    if (fill.status !== 'filled') {
      if (tag === 'rollback') rollArmed = true; // keep trying while the trend holds
      continue;
    }
    filledOrders++;
    if (tag === 'probe' && fill.side === 'buy') {
      probeLots = BigInt(fill.qty);
      const scale = state.symbols.get(fill.symbol)?.price_scale ?? 5;
      probeFillPrice = Number(fill.price) / 10 ** scale;
      probeFillBar = state.seq;
    } else if (tag === 'probe' && fill.side === 'sell') {
      probeLots = 0n;
    } else if (tag === 'rollout') {
      rollArmed = true;
      rollFillBar = state.seq;
    } else if (tag === 'rollback') {
      rollArmed = false;
    } else if (tag === 'stop') {
      probeLots = 0n;
      rollArmed = false;
    }
  }
}

await runBars({
  onBatch(state, batch) {
    absorbFills(state, batch);
    const bar = batch.bars.find((b) => b.symbol === ASSET);
    if (bar === undefined) return []; // a minute with no cbBTC bar: nothing to decide on
    const priceScale = state.symbols.get(ASSET)?.price_scale ?? 5;
    const close = Number(bar.c) / 10 ** priceScale;
    closeHistory.push(close);
    const k = state.seq;

    const position = state.positions.get(ASSET);
    const heldQty = position?.qty ?? 0n;
    const heldCost = position?.cost ?? 0n;
    const heldValueUnits = heldQty === 0n ? 0n : state.value(ASSET, heldQty);
    const heldValue = Number(heldValueUnits) / 1e6;
    const coreQty = heldQty > probeLots ? heldQty - probeLots : 0n;
    const coreValue = coreQty === 0n ? 0 : Number(state.value(ASSET, coreQty)) / 1e6;
    const coreValueUnits = coreQty === 0n ? 0n : state.value(ASSET, coreQty);
    const equity = Number(state.equity) / 1e6;
    const cash = Number(state.cash) / 1e6;
    const momentum5 = closeHistory.length > 5 ? close / closeHistory[closeHistory.length - 6] - 1 : 0;

    const place = (order: OrderInput, tag: Tag): OrderInput[] => {
      nextOrderNo++;
      order.client_id = `${TAG_PREFIX[tag]}${nextOrderNo}`;
      tagByClientId.set(order.client_id, tag);
      return [order];
    };
    /** Qty that sells one tranche of the core at the latest close (all of it, if little is left). */
    const oneTrancheQty = (): bigint => {
      if (coreQty === 0n || coreValueUnits === 0n) return 0n;
      if (coreValueUnits <= 2n * STEP_SELL_VALUE) return coreQty;
      return (coreQty * STEP_SELL_VALUE + coreValueUnits - 1n) / coreValueUnits;
    };
    const probeExitOrder = (): OrderInput[] | null => {
      if (probeLots === 0n) return null;
      const age = k - probeFillBar;
      const gain = probeFillPrice > 0 ? close / probeFillPrice - 1 : 0;
      if (momentum5 < 0 || age >= PROBE_MAX_HOLD || gain >= PROBE_TAKE || gain <= -PROBE_CUT) {
        return place({ side: 'sell', symbol: ASSET, qty: probeLots, max_slippage_bps: ORDER_SLIP_BPS }, 'probe');
      }
      return null;
    };
    const probeEntryOrder = (): OrderInput[] | null => {
      if (probeLots !== 0n || rollArmed) return null;
      if (filledOrders >= fillsDueBy(k)) return null;
      if (cash < 110 || heldValue + 110 > TARGET_FRACTION * equity + 1) return null;
      if (k >= PROBE_RELAX_BAR) {
        return place({ side: 'buy', symbol: ASSET, notional_quote_units: PROBE_QUOTE, max_slippage_bps: ORDER_SLIP_BPS }, 'probe');
      }
      if (closeHistory.length > 31) {
        const drift30 = close / closeHistory[closeHistory.length - 32] - 1;
        if (Math.abs(drift30) < QUIET_BAND) {
          return place({ side: 'buy', symbol: ASSET, notional_quote_units: PROBE_QUOTE, max_slippage_bps: ORDER_SLIP_BPS }, 'probe');
        }
      }
      return null;
    };

    if (state.warmingUp) return [];
    // During the observation window only the cadence overlay may trade.
    if (k < OBSERVE_BARS) return probeExitOrder() ?? probeEntryOrder() ?? [];

    // Donchian channel over the closes before this one.
    const seen = closeHistory.length;
    if (seen > BREAKOUT_LOOKBACK) {
      const windowHigh = Math.max(...closeHistory.slice(seen - 1 - BREAKOUT_LOOKBACK, seen - 1));
      if (close > windowHigh) trendUp = true;
    }
    if (trendUp && seen > BREAKDOWN_LOOKBACK) {
      const windowLow = Math.min(...closeHistory.slice(seen - 1 - BREAKDOWN_LOOKBACK, seen - 1));
      if (close < windowLow) trendUp = false;
    }

    // Portfolio stop, judged on the core's money (a lone probe never trips it).
    if (heldQty > 0n && heldCost > 0n && coreQty > 0n && heldValue / (Number(heldCost) / 1e6) - 1 <= -STOP_FRACTION) {
      trendUp = false;
      stopCount++;
      coolDownUntil = k + (stopCount >= 2 ? PARK_BARS : COOLDOWN_BARS);
      return place({ side: 'sell', symbol: ASSET, qty: heldQty, max_slippage_bps: STOP_SLIP_BPS }, 'stop');
    }

    const aim = (k < coolDownUntil ? 0 : trendUp ? 1 : 0) * TARGET_FRACTION * equity;

    const exit = probeExitOrder();
    if (exit !== null) return exit;

    // Buy back a rolled tranche while the trend holds and the core is under target.
    if (rollArmed && trendUp && k >= rollFillBar + ROLL_WAIT_BARS && cash >= 100 && heldValue < aim - 50) {
      return place({ side: 'buy', symbol: ASSET, notional_quote_units: STEP_QUOTE, max_slippage_bps: ORDER_SLIP_BPS }, 'rollback');
    }
    // Core: step toward the target exposure in $100 tranches.
    if (coreValue < aim - 50 && cash >= 100) {
      let spend = Math.min(100, aim - coreValue, cash);
      spend = Math.max(100, spend);
      if (spend >= 100 && spend <= cash) {
        return place({ side: 'buy', symbol: ASSET, notional_quote_units: BigInt(Math.floor(spend * 1e6)), max_slippage_bps: ORDER_SLIP_BPS }, 'core');
      }
    }
    if (coreValue > aim + 50 && coreQty > 0n) {
      const qty = oneTrancheQty();
      if (qty > 0n) return place({ side: 'sell', symbol: ASSET, qty, max_slippage_bps: ORDER_SLIP_BPS }, 'core');
    }
    // Cadence overlay: roll one tranche out and back, or probe, while fills are due.
    if (k < OVERLAY_LAST_BAR && probeLots === 0n && filledOrders < fillsDueBy(k)) {
      if (trendUp && coreValue >= aim - 50 && coreQty > 0n && !rollArmed) {
        const qty = oneTrancheQty();
        if (qty > 0n && qty < coreQty) {
          return place({ side: 'sell', symbol: ASSET, qty, max_slippage_bps: ORDER_SLIP_BPS }, 'rollout');
        }
      }
      const entry = probeEntryOrder();
      if (entry !== null) return entry;
    }
    return [];
  },
});
