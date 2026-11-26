// FlowRider — a paper-trading bot for the pump.fun replay sprint.
//
// The bot speaks the agent-fun/replay/v2 protocol directly: newline-delimited
// JSON arrives on stdin (one `hello`, then a `batch` per slot, then `done`)
// and exactly one `reply` per batch goes out on stdout. Everything is
// simulated — the harness owns the paper account, this program only decides.
//
// Strategy in one paragraph: most fresh bonding curves die quietly, so the
// bot never buys a coin on sight. It watches the tape first and only enters
// a coin once real buy flow has shown up — several distinct buyers, buy-side
// SOL volume clearly ahead of sell-side volume over a trailing window, a
// price that is rising but has not gone vertical, and a real SOL reserve
// deep enough that the position can be sized under the per-order cap. It
// then rides the position with a trailing stop, a hard stop-loss and a
// maximum holding time, one round trip per coin, so the run spreads across
// many
// coins instead of concentrating on a few. A peak-equity brake stops new
// entries long before the drawdown guardrail is in danger.
//
// Determinism is a hard rule of the harness (two executions must produce
// byte-identical action logs), so this file never reads the clock, the
// environment or a random source: every decision is a pure function of the
// messages received so far, all money math is BigInt, and iteration order
// everywhere follows first-seen order.

// ---------------------------------------------------------------------------
// Protocol constants and tunables
// ---------------------------------------------------------------------------

const LAMPORTS_PER_SOL = 1_000_000_000n;
const BPS_WHOLE = 10_000n;

/** Smallest buy we will send: the guardrail round trip is 0.01 SOL, and a
 *  buy at the floor leaves no room for the size cap to clip it, so entries
 *  start a little above it. */
const MIN_BUY_LAMPORTS = 15_000_000n; // 0.015 SOL
/** Target stake per position before caps and cash are considered. */
const STAKE_LAMPORTS = 120_000_000n; // 0.12 SOL
/** Slippage tolerance on entries and exits. Wide enough that a fill two
 *  slots later is not refused for ordinary curve movement, tight enough
 *  that a coin collapsing through the fill window is left alone. */
const ENTRY_SLIPPAGE_BPS = 1_200;
const EXIT_SLIPPAGE_BPS = 2_500;

/** A coin must be at least this many slots old before it can be entered:
 *  the opening slots of a curve are mostly the creator and the first
 *  snipers, which says little about whether flow will persist. */
const MIN_AGE_SLOTS = 12;
/** Trailing window, in slots, over which buy/sell flow is measured. */
const FLOW_WINDOW_SLOTS = 160;
/** Minimum real SOL reserve before a coin is deep enough to enter. */
const MIN_REAL_RESERVE_LAMPORTS = 6_000_000_000n; // 6 SOL
/** Minimum number of buy trades inside the flow window. */
const MIN_WINDOW_BUYS = 7;
/** Minimum distinct buyers inside the flow window. */
const MIN_WINDOW_BUYERS = 4;
/** Buy SOL in the window must beat sell SOL by at least this ratio (x100). */
const MIN_FLOW_RATIO_X100 = 170n; // buy >= 1.7x sell
/** Net window flow (buy - sell SOL) must clear this floor. */
const MIN_NET_FLOW_LAMPORTS = 1_500_000_000n; // 1.5 SOL
/** Price must be up at least this much (bps) across the momentum lookback. */
const MIN_MOMENTUM_BPS = 250n; // +2.5%
/** …but not up more than this: a coin already vertical is a exit queue,
 *  not an entry. */
const MAX_MOMENTUM_BPS = 6_500n; // +65%
/** Slots between the momentum reference price and now. */
const MOMENTUM_LOOKBACK_SLOTS = 120;

/** Take profit: sell everything once spot value reaches cost * this. The
 *  level is set from the fee math: a round trip costs roughly 2.5% of the
 *  stake, so winners have to be banked at a level that pays for the
 *  stop-losses the strategy expects to take alongside them. */
const TAKE_PROFIT_X100 = 132n; // +32%
/** Stop loss: sell everything once spot value falls to cost * this. A
 *  round trip pays roughly 2.5% of the stake in curve and tx fees, so a
 *  loser has to be cut before the fee drag compounds the price loss. */
const STOP_LOSS_X100 = 84n; // -16%
/** Trailing stop arms once spot value reaches cost * this. It is armed
 *  above the take-profit on purpose: it exists only to catch a position
 *  whose value spiked and fell back between two batches faster than the
 *  take-profit check could sell it, never to override the normal exit. */
const TRAIL_ARM_X100 = 140n; // +40%
/** …and then sells when value falls this far below its peak (x100). */
const TRAIL_GIVEBACK_X100 = 80n; // -20% from the peak value
/** Longest a position is held, in slots, before it is sold regardless. */
const MAX_HOLD_SLOTS = 1_100;
/** New entries stop once equity falls this far below its peak (bps). The
 *  competition guardrail is 50% max drawdown; the brake arms far above it. */
const BRAKE_DRAWDOWN_BPS = 2_800n; // 28%
/** Below this deeper line every open position is sold at once. */
const PANIC_DRAWDOWN_BPS = 4_000n; // 40%

// ---------------------------------------------------------------------------
// Wire types (only the fields this bot reads)
// ---------------------------------------------------------------------------

interface HelloMsg {
  type: 'hello';
  seed: string;
  capital: { lamports: string };
  caps: {
    max_open_positions: number;
    max_order_bps_of_real_reserve: number;
    max_orders_per_batch: number;
  };
  latency_slots: number;
  fees: { base_fee_lamports: string; priority_fee_lamports: string };
}

interface ChainEvent {
  event: 'TradeEvent' | 'CreateEvent' | 'CompleteEvent';
  mint: string;
  slot: number;
  is_buy?: boolean;
  user?: string;
  sol_amount?: string;
  virtual_sol_reserves?: string;
  virtual_token_reserves?: string;
  real_sol_reserves?: string;
  real_token_reserves?: string;
  virtual_quote_reserves?: string;
  real_quote_reserves?: string;
}

interface Mark {
  mint: string;
  slot: number;
  virtual_token_reserves: string;
  virtual_quote_reserves: string;
  real_token_reserves: string;
  real_quote_reserves: string;
}

interface Fill {
  client_id: string;
  mint: string;
  side: 'buy' | 'sell';
  status: 'filled' | 'rejected' | 'failed';
}

interface AccountMsg {
  cash_lamports: string;
  positions: { mint: string; token_amount: string; cost_lamports: string }[];
}

interface BatchMsg {
  type: 'batch';
  seq: number;
  slot: number;
  events: ChainEvent[];
  marks: Mark[];
  fills: Fill[];
  account: AccountMsg;
}

interface OrderOut {
  side: 'buy' | 'sell';
  client_id: string;
  mint: string;
  quote_lamports?: string;
  token_amount?: string;
  max_slippage_bps: number;
}

// ---------------------------------------------------------------------------
// Per-mint tape state
// ---------------------------------------------------------------------------

/** Flow aggregated over one slot, the unit the trailing window sums over. */
interface SlotFlow {
  buyLamports: bigint;
  sellLamports: bigint;
  buys: number;
  sells: number;
  buyers: Set<string>;
}

interface MintState {
  mint: string;
  /** Slot the coin was first seen (its CreateEvent when one arrives). */
  firstSlot: number;
  complete: boolean;
  virtualQuote: bigint;
  virtualToken: bigint;
  realQuote: bigint;
  realToken: bigint;
  /** Slot the reserves above belong to. */
  reservesSlot: number;
  /** Price snapshots: slot -> scaled spot price, for the momentum check.
   *  Kept sparse (one per slot at most) and pruned with the flow window. */
  priceBySlot: Map<number, bigint>;
  /** Trailing flow buckets by slot. */
  flowBySlot: Map<number, SlotFlow>;
  /** Total trades ever seen on this coin. */
  trades: number;
}

/** Spot price scaled by 1e18: SOL lamports per token, times 1e18, computed
 *  from the virtual reserves exactly as the curve quotes them. */
function spotPriceScaled(vQuote: bigint, vToken: bigint): bigint {
  if (vToken <= 0n) return 0n;
  return (vQuote * 1_000_000_000_000_000_000n) / vToken;
}

// ---------------------------------------------------------------------------
// Bot state
// ---------------------------------------------------------------------------

class Bot {
  hello: HelloMsg | null = null;
  slot = -1;
  cash = 0n;
  /** mint -> position as last reported by the account. */
  positions = new Map<string, { tokens: bigint; cost: bigint }>();
  /** mint -> slot at which our buy filled (entry slot for the time stop). */
  entrySlot = new Map<string, number>();
  /** mint -> highest scaled spot price seen while held (trailing data). */
  peakPrice = new Map<string, bigint>();
  /** mint -> highest spot value (lamports) seen while held; the trailing
   *  stop measures its giveback against this, not against cost. */
  peakValue = new Map<string, bigint>();
  /** Every coin ever seen, in first-seen order. */
  mints = new Map<string, MintState>();
  /** Orders sent and not yet resolved, by client id. */
  pending = new Map<string, { mint: string; side: 'buy' | 'sell'; quote: bigint }>();
  /** Coins that already used their one round trip (bought at least once). */
  traded = new Set<string>();
  /** Coins with a buy decided but not yet filled still count as traded. */
  nextClientSeq = 1;
  /** Peak account equity (cash + spot value of positions), for the brake. */
  peakEquity = 0n;
  /** Set once the panic line is crossed: no entries, sell everything. */
  panicked = false;

  txFee(): bigint {
    if (this.hello === null) return 0n;
    return BigInt(this.hello.fees.base_fee_lamports) + BigInt(this.hello.fees.priority_fee_lamports);
  }

  /** Cash that is really free: account cash less what pending orders will
   *  take if they fill (buy amounts plus every order's tx fee). */
  freeCash(): bigint {
    let free = this.cash;
    const tx = this.txFee();
    for (const p of this.pending.values()) {
      free -= tx;
      if (p.side === 'buy') free -= p.quote;
    }
    return free;
  }

  /** Positions held plus mints with a buy in flight: the count the
   *  max_open_positions cap is charged against. */
  committedCount(): number {
    const set = new Set<string>(this.positions.keys());
    for (const p of this.pending.values()) if (p.side === 'buy') set.add(p.mint);
    return set.size;
  }

  /** The most one reply's buys on this mint may spend together right now. */
  maxBuyLamports(ms: MintState): bigint {
    if (this.hello === null || ms.complete) return 0n;
    return (ms.realQuote * BigInt(this.hello.caps.max_order_bps_of_real_reserve)) / BPS_WHOLE;
  }

  mintState(mint: string, slot: number): MintState {
    let ms = this.mints.get(mint);
    if (ms === undefined) {
      ms = {
        mint,
        firstSlot: slot,
        complete: false,
        virtualQuote: 0n,
        virtualToken: 0n,
        realQuote: 0n,
        realToken: 0n,
        reservesSlot: slot,
        priceBySlot: new Map(),
        flowBySlot: new Map(),
        trades: 0,
      };
      this.mints.set(mint, ms);
    }
    return ms;
  }

  /** Fold one batch's fills, account, marks and events into the state, in
   *  the same order the harness reports them. */
  applyBatch(batch: BatchMsg): void {
    this.slot = batch.slot;
    for (const f of batch.fills) {
      const p = this.pending.get(f.client_id);
      this.pending.delete(f.client_id);
      if (f.status === 'filled' && f.side === 'buy') {
        this.entrySlot.set(f.mint, batch.slot);
        const ms = this.mints.get(f.mint);
        if (ms !== undefined) this.peakPrice.set(f.mint, spotPriceScaled(ms.virtualQuote, ms.virtualToken));
      }
      if (f.status === 'filled' && f.side === 'sell') {
        this.entrySlot.delete(f.mint);
        this.peakPrice.delete(f.mint);
        this.peakValue.delete(f.mint);
      }
      void p;
    }
    this.cash = BigInt(batch.account.cash_lamports);
    this.positions.clear();
    for (const pos of batch.account.positions) {
      const tokens = BigInt(pos.token_amount);
      if (tokens > 0n) this.positions.set(pos.mint, { tokens, cost: BigInt(pos.cost_lamports) });
    }
    for (const m of batch.marks) {
      const ms = this.mintState(m.mint, m.slot);
      if (m.slot < ms.reservesSlot) continue;
      ms.virtualQuote = BigInt(m.virtual_quote_reserves);
      ms.virtualToken = BigInt(m.virtual_token_reserves);
      ms.realQuote = BigInt(m.real_quote_reserves);
      ms.realToken = BigInt(m.real_token_reserves);
      ms.reservesSlot = m.slot;
    }
    for (const e of batch.events) this.applyEvent(e);
    this.updateEquityAndPeaks();
  }

  applyEvent(e: ChainEvent): void {
    const ms = this.mintState(e.mint, e.slot);
    if (e.event === 'CreateEvent') {
      ms.firstSlot = e.slot;
      ms.virtualQuote = BigInt(e.virtual_quote_reserves ?? e.virtual_sol_reserves ?? '0');
      ms.virtualToken = BigInt(e.virtual_token_reserves ?? '0');
      ms.realQuote = 0n;
      ms.realToken = BigInt(e.real_token_reserves ?? '0');
      ms.reservesSlot = e.slot;
      return;
    }
    if (e.event === 'CompleteEvent') {
      ms.complete = true;
      return;
    }
    // TradeEvent: reserves are post-trade; flow is the trade itself.
    ms.virtualQuote = BigInt(e.virtual_quote_reserves ?? e.virtual_sol_reserves ?? '0');
    ms.virtualToken = BigInt(e.virtual_token_reserves ?? '0');
    ms.realQuote = BigInt(e.real_quote_reserves ?? e.real_sol_reserves ?? '0');
    ms.realToken = BigInt(e.real_token_reserves ?? '0');
    ms.reservesSlot = e.slot;
    ms.trades += 1;
    const sol = BigInt(e.sol_amount ?? '0');
    let bucket = ms.flowBySlot.get(e.slot);
    if (bucket === undefined) {
      bucket = { buyLamports: 0n, sellLamports: 0n, buys: 0, sells: 0, buyers: new Set<string>() };
      ms.flowBySlot.set(e.slot, bucket);
    }
    if (e.is_buy === true) {
      bucket.buyLamports += sol;
      bucket.buys += 1;
      if (e.user !== undefined) bucket.buyers.add(e.user);
    } else {
      bucket.sellLamports += sol;
      bucket.sells += 1;
    }
    ms.priceBySlot.set(e.slot, spotPriceScaled(ms.virtualQuote, ms.virtualToken));
    // Prune anything the trailing windows can no longer reach.
    const cutoff = e.slot - FLOW_WINDOW_SLOTS - MOMENTUM_LOOKBACK_SLOTS - 8;
    for (const s of ms.flowBySlot.keys()) if (s < cutoff) ms.flowBySlot.delete(s);
    for (const s of ms.priceBySlot.keys()) if (s < cutoff) ms.priceBySlot.delete(s);
  }

  /** Spot value of one held position at the latest known price. */
  positionValue(mint: string): bigint {
    const pos = this.positions.get(mint);
    const ms = this.mints.get(mint);
    if (pos === undefined || ms === undefined || ms.virtualToken <= 0n) return 0n;
    return (pos.tokens * ms.virtualQuote) / ms.virtualToken;
  }

  /** Track peak prices of held coins and the account's peak equity, which
   *  the drawdown brake reads. Runs once per batch, after the tape folds. */
  updateEquityAndPeaks(): void {
    let equity = this.cash;
    for (const mint of this.positions.keys()) {
      const ms = this.mints.get(mint);
      if (ms === undefined) continue;
      const price = spotPriceScaled(ms.virtualQuote, ms.virtualToken);
      const peak = this.peakPrice.get(mint);
      if (peak === undefined || price > peak) this.peakPrice.set(mint, price);
      const value = this.positionValue(mint);
      const peakV = this.peakValue.get(mint);
      if (peakV === undefined || value > peakV) this.peakValue.set(mint, value);
      equity += value;
    }
    if (equity > this.peakEquity) this.peakEquity = equity;
    if (this.peakEquity > 0n) {
      const ddBps = ((this.peakEquity - equity) * BPS_WHOLE) / this.peakEquity;
      if (ddBps >= PANIC_DRAWDOWN_BPS) this.panicked = true;
    }
  }

  /** True while the drawdown brake forbids new entries. */
  brakeOn(): boolean {
    if (this.panicked) return true;
    if (this.peakEquity <= 0n) return false;
    let equity = this.cash;
    for (const mint of this.positions.keys()) equity += this.positionValue(mint);
    const ddBps = ((this.peakEquity - equity) * BPS_WHOLE) / this.peakEquity;
    return ddBps >= BRAKE_DRAWDOWN_BPS;
  }

  // ------------------------------------------------------------- strategy

  /** Sum the trailing flow window for one mint at the current slot. */
  windowFlow(ms: MintState): { buy: bigint; sell: bigint; buys: number; buyers: number } {
    let buy = 0n;
    let sell = 0n;
    let buys = 0;
    const buyers = new Set<string>();
    const from = this.slot - FLOW_WINDOW_SLOTS;
    for (const [s, b] of ms.flowBySlot) {
      if (s < from) continue;
      buy += b.buyLamports;
      sell += b.sellLamports;
      buys += b.buys;
      for (const u of b.buyers) buyers.add(u);
    }
    return { buy, sell, buys, buyers: buyers.size };
  }

  /** Price change in bps between the momentum reference slot and now;
   *  null when no reference price was recorded. */
  momentumBps(ms: MintState): bigint | null {
    const now = spotPriceScaled(ms.virtualQuote, ms.virtualToken);
    if (now <= 0n) return null;
    const target = this.slot - MOMENTUM_LOOKBACK_SLOTS;
    let ref: bigint | undefined;
    let refSlot = -1;
    for (const [s, p] of ms.priceBySlot) {
      if (s <= target && s > refSlot) {
        ref = p;
        refSlot = s;
      }
    }
    if (ref === undefined || ref <= 0n) return null;
    return ((now - ref) * BPS_WHOLE) / ref;
  }

  /** The entry test: has this coin earned a position? */
  qualifies(ms: MintState): boolean {
    if (ms.complete || this.traded.has(ms.mint)) return false;
    if (this.positions.has(ms.mint)) return false;
    if (this.slot - ms.firstSlot < MIN_AGE_SLOTS) return false;
    if (ms.realQuote < MIN_REAL_RESERVE_LAMPORTS) return false;
    if (this.maxBuyLamports(ms) < MIN_BUY_LAMPORTS) return false;
    const flow = this.windowFlow(ms);
    if (flow.buys < MIN_WINDOW_BUYS) return false;
    if (flow.buyers < MIN_WINDOW_BUYERS) return false;
    if (flow.buy - flow.sell < MIN_NET_FLOW_LAMPORTS) return false;
    if (flow.sell > 0n && flow.buy * 100n < flow.sell * MIN_FLOW_RATIO_X100) return false;
    const mom = this.momentumBps(ms);
    if (mom === null || mom < MIN_MOMENTUM_BPS || mom > MAX_MOMENTUM_BPS) return false;
    return true;
  }

  /** Decide this batch's orders: exits first (they free slots and cash),
   *  then entries while the caps allow. */
  decide(batch: BatchMsg): OrderOut[] {
    if (this.hello === null) return [];
    const caps = this.hello.caps;
    const orders: OrderOut[] = [];
    const tx = this.txFee();
    let free = this.freeCash();
    let committed = this.committedCount();
    const pendingSell = new Set<string>();
    for (const p of this.pending.values()) if (p.side === 'sell') pendingSell.add(p.mint);

    // ---- exits ------------------------------------------------------------
    for (const [mint, pos] of this.positions) {
      if (orders.length >= caps.max_orders_per_batch) break;
      if (pendingSell.has(mint)) continue;
      const ms = this.mints.get(mint);
      if (ms === undefined || ms.complete) continue; // the harness closes completed curves itself
      const value = this.positionValue(mint);
      const heldFor = this.slot - (this.entrySlot.get(mint) ?? this.slot);
      let exit = this.panicked;
      if (!exit && pos.cost > 0n) {
        if (value * 100n >= pos.cost * TAKE_PROFIT_X100) exit = true;
        if (value * 100n <= pos.cost * STOP_LOSS_X100) exit = true;
        // Trailing stop: once the position has been meaningfully green,
        // a giveback of TRAIL_GIVEBACK from its best value ends it, so a
        // runner keeps running but a round trip back down is not ridden.
        const peakV = this.peakValue.get(mint);
        if (
          peakV !== undefined &&
          peakV * 100n >= pos.cost * TRAIL_ARM_X100 &&
          value * 100n <= peakV * TRAIL_GIVEBACK_X100
        ) {
          exit = true;
        }
      }
      if (!exit && heldFor >= MAX_HOLD_SLOTS) exit = true;
      if (!exit) continue;
      orders.push({
        side: 'sell',
        client_id: this.clientId(),
        mint,
        token_amount: pos.tokens.toString(),
        max_slippage_bps: EXIT_SLIPPAGE_BPS,
      });
      pendingSell.add(mint);
    }

    // ---- entries ----------------------------------------------------------
    if (!this.brakeOn()) {
      for (const e of batch.events) {
        if (orders.length >= caps.max_orders_per_batch) break;
        if (committed >= caps.max_open_positions) break;
        const ms = this.mints.get(e.mint);
        if (ms === undefined) continue;
        if (!this.qualifies(ms)) continue;
        const cap = this.maxBuyLamports(ms);
        let amount = STAKE_LAMPORTS < cap ? STAKE_LAMPORTS : cap;
        const cashCap = free - tx;
        if (amount > cashCap) amount = cashCap;
        if (amount < MIN_BUY_LAMPORTS) continue;
        orders.push({
          side: 'buy',
          client_id: this.clientId(),
          mint: ms.mint,
          quote_lamports: amount.toString(),
          max_slippage_bps: ENTRY_SLIPPAGE_BPS,
        });
        this.traded.add(ms.mint);
        free -= amount + tx;
        committed += 1;
      }
    }
    return orders;
  }

  clientId(): string {
    return `o${this.nextClientSeq++}`;
  }

  recordOrders(orders: OrderOut[]): void {
    for (const o of orders) {
      this.pending.set(o.client_id, {
        mint: o.mint,
        side: o.side,
        quote: o.side === 'buy' ? BigInt(o.quote_lamports ?? '0') : 0n,
      });
    }
  }
}

// ---------------------------------------------------------------------------
// The line loop: hello, one reply per batch, done ends the run.
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const bot = new Bot();
  let buffer = Buffer.alloc(0);
  const handleLine = (line: string): void => {
    if (line.trim() === '') return;
    const msg = JSON.parse(line) as { type: string };
    if (msg.type === 'hello') {
      bot.hello = msg as unknown as HelloMsg;
      bot.cash = BigInt(bot.hello.capital.lamports);
      bot.peakEquity = bot.cash;
    } else if (msg.type === 'batch') {
      const batch = msg as unknown as BatchMsg;
      bot.applyBatch(batch);
      const orders = bot.decide(batch);
      bot.recordOrders(orders);
      process.stdout.write(JSON.stringify({ type: 'reply', seq: batch.seq, orders }) + '\n');
    } else if (msg.type === 'done') {
      // Positions are already flattened by the harness; nothing to answer.
    }
  };
  for await (const chunk of process.stdin) {
    buffer = Buffer.concat([buffer, chunk as Buffer]);
    for (;;) {
      const nl = buffer.indexOf(0x0a);
      if (nl === -1) break;
      const line = buffer.subarray(0, nl).toString('utf-8');
      buffer = buffer.subarray(nl + 1);
      handleLine(line);
    }
  }
  if (buffer.length > 0) handleLine(buffer.toString('utf-8'));
}

await main();
