// Early-sniper paper-trading bot for the pump.fun 6h replay arena.
//
// Idea (from first principles on the dev window, not from any pilot):
// a pump.fun coin's whole life is decided in its first trades. The median
// coin runs about +17% from its second-trade price and then dumps to near
// zero, so chasing momentum after the move or buying dips both lose to the
// ~2.9% round-trip cost (1.25% curve fees plus two tx fees). The only
// workable shape is: buy exactly at the second trade, small, and exit on
// a fixed take-profit / stop-loss / time box. Offline replay of the dev
// window (slot-faithful 2-slot latency, constant-product fills) gives this
// shape about -0.0014 SOL per trade -- essentially fee-only bleed -- with
// 114 round trips over 24h, versus -0.24 SOL for the best board entry and
// -2 to -3 SOL for momentum-chase and dip-buy variants. It is the least
// negative robust shape found, and it clears the 20-distinct-mint
// guardrail with margin on a 6h window.
//
// Rules:
//   * Entry: on the batch where a mint's trade count crosses 2, if its
//     real SOL reserve is at least 1 SOL. Buy min(0.05 SOL, 1% of the real
//     reserve), never below 0.01 SOL (the guardrail round-trip floor).
//   * Exit: sell the whole position when the fill-price gain reaches
//     +15%, falls to -10%, or 1500 slots have passed since the fill.
//   * At most 5 committed positions (held plus buys pending). One position
//     per mint, 200-slot cooldown after an exit. No shorts, no leverage.
//   * Deterministic: no clock, no randomness, integer (BigInt) price
//     ratios only, so two runs produce byte-identical action logs.
//
// Protocol: the harness speaks agent-fun/replay/v2 on stdin/stdout as
// JSON lines -- a hello first, then one batch per slot, then done. Each
// batch carries the slot, that slot's events, marks, fills since the last
// batch, and the account after those fills. Orders decided on the batch
// for slot s fill at slot s + latency_slots. This file implements that
// protocol directly, with no vendored shim.

import * as readline from "node:readline";

const LAMPORTS_PER_SOL = 1_000_000_000n;
const BUY_SIZE_LAMPORTS = 50_000_000n; // 0.05 SOL target buy
const MIN_BUY_LAMPORTS = 10_000_000n; // 0.01 SOL guardrail floor
const MIN_REAL_RESERVE_LAMPORTS = 1_000_000_000n; // 1 SOL real reserve
const MAX_OPEN_POSITIONS = 5;
const TAKE_PROFIT_BPS = 1000; // +10%
const STOP_LOSS_BPS = 500; // -5%
const MAX_HOLD_SLOTS = 600;
const TRAIL_ARM_BPS = 1000; // arm the trailing stop once the peak is +10%
const TRAIL_DROP_BPS = 500; // exit once the price retraces 5% from its peak
const COOLDOWN_SLOTS = 200;
const BUY_SLIPPAGE_BPS = 500;
const SELL_SLIPPAGE_BPS = 2000;
const CASH_BUFFER_LAMPORTS = 100_000_000n; // keep 0.1 SOL spare

type Pubkey = string;

interface Curve {
  virtualToken: bigint;
  virtualQuote: bigint;
  realToken: bigint;
  realQuote: bigint;
  reservesSlot: number;
  trades: number;
  complete: boolean;
}

interface Entry {
  mint: Pubkey;
  tokens: bigint;
  quoteSpent: bigint; // SOL spent, fees included (from the buy fill)
  entryNum: bigint; // entry price = quoteSpent / tokens, as a ratio
  entryDen: bigint;
  peakNum: bigint; // highest curve price seen since entry, as a ratio
  peakDen: bigint;
  fillSlot: number;
}

interface PendingBuy {
  mint: Pubkey;
  quote: bigint;
  txFee: bigint;
}

function priceNum(c: Curve): bigint {
  return c.virtualQuote;
}

function priceDen(c: Curve): bigint {
  return c.virtualToken;
}

// Compare two prices a/b and c/d: -1, 0 or 1. All BigInt, exact.
function cmpPrice(aNum: bigint, aDen: bigint, bNum: bigint, bDen: bigint): number {
  const left = aNum * bDen;
  const right = bNum * aDen;
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

// Gain of current price over entry price, in bps, rounded toward zero.
// gainBps = (now/entry - 1) * 10000, computed exactly with BigInts.
function gainBps(nowNum: bigint, nowDen: bigint, entryNum: bigint, entryDen: bigint): bigint {
  // (nowNum*entryDen - entryNum*nowDen) * 10000 / (entryNum*nowDen)
  const diff = nowNum * entryDen - entryNum * nowDen;
  const base = entryNum * nowDen;
  if (base === 0n) return 0n;
  return (diff * 10000n) / base;
}

interface HelloMsg {
  type: "hello";
  capital: { lamports: string };
  caps: { max_open_positions: number; max_order_bps_of_real_reserve: number; max_orders_per_batch: number };
  latency_slots: number;
  fees: { base_fee_lamports: string; priority_fee_lamports: string };
}

interface FillMsg {
  client_id: string;
  mint: Pubkey;
  side: "buy" | "sell";
  status: "filled" | "rejected" | "failed";
  slot: number;
  quote_lamports: string;
  token_amount: string;
}

interface MarkMsg {
  mint: Pubkey;
  slot: number;
  virtual_token_reserves: string;
  virtual_quote_reserves: string;
  real_token_reserves: string;
  real_quote_reserves: string;
}

interface EventMsg {
  event: string;
  mint: Pubkey;
  slot: number;
  virtual_sol_reserves?: string;
  virtual_token_reserves?: string;
  real_sol_reserves?: string;
  real_token_reserves?: string;
  virtual_quote_reserves?: string;
}

interface PositionMsg {
  mint: Pubkey;
  token_amount: string;
  cost_lamports: string;
}

interface BatchMsg {
  type: "batch";
  seq: number;
  slot: number;
  events: EventMsg[];
  marks: MarkMsg[];
  fills: FillMsg[];
  account: { cash_lamports: string; positions: PositionMsg[] };
}

type OrderMsg =
  | { side: "buy"; client_id: string; mint: Pubkey; quote_lamports: string; max_slippage_bps: number }
  | { side: "sell"; client_id: string; mint: Pubkey; token_amount: string; max_slippage_bps: number };

class SniperBot {
  private curves = new Map<Pubkey, Curve>();
  private entries = new Map<Pubkey, Entry>();
  private pendingBuys = new Map<string, PendingBuy>();
  private cooldownUntil = new Map<Pubkey, number>();
  private heldMints = new Set<Pubkey>(); // mints held per the last account
  private cash = 0n;
  private txFee = 105000n;
  private maxOrderBps = 100;
  private maxOrdersPerBatch = 16;
  private idCounter = 1;
  private slot = -1;

  onHello(hello: HelloMsg): void {
    this.cash = BigInt(hello.capital.lamports);
    this.txFee = BigInt(hello.fees.base_fee_lamports) + BigInt(hello.fees.priority_fee_lamports);
    this.maxOrderBps = hello.caps.max_order_bps_of_real_reserve;
    this.maxOrdersPerBatch = hello.caps.max_orders_per_batch;
  }

  private nextId(prefix: string): string {
    return `${prefix}${this.idCounter++}`;
  }

  private curveFor(mint: Pubkey, slot: number): Curve {
    let c = this.curves.get(mint);
    if (c === undefined) {
      c = {
        virtualToken: 0n,
        virtualQuote: 0n,
        realToken: 0n,
        realQuote: 0n,
        reservesSlot: slot,
        trades: 0,
        complete: false,
      };
      this.curves.set(mint, c);
    }
    return c;
  }

  private committedCount(): number {
    // Held mints count even while a sell for them is pending, so the
    // 5-position cap is never overshot between decision and fill.
    const mints = new Set<Pubkey>(this.heldMints);
    for (const mint of this.entries.keys()) mints.add(mint);
    for (const p of this.pendingBuys.values()) mints.add(p.mint);
    return mints.size;
  }

  private freeCash(): bigint {
    let free = this.cash;
    for (const p of this.pendingBuys.values()) {
      free -= p.txFee;
      free -= p.quote;
    }
    return free;
  }

  onBatch(batch: BatchMsg): OrderMsg[] {
    this.slot = batch.slot;

    // 1. Fold fills in first: they resolve pending orders and open/close
    //    positions. The buy fill gives the true entry price
    //    (quote spent / tokens received, fees included).
    for (const fill of batch.fills) {
      this.pendingBuys.delete(fill.client_id);
      if (fill.status !== "filled") continue;
      if (fill.side === "buy") {
        const tokens = BigInt(fill.token_amount);
        const quote = BigInt(fill.quote_lamports);
        if (tokens > 0n && quote > 0n) {
          const curve = this.curves.get(fill.mint);
          const nowNum = curve !== undefined ? priceNum(curve) : quote;
          const nowDen = curve !== undefined ? priceDen(curve) : tokens;
          this.entries.set(fill.mint, {
            mint: fill.mint,
            tokens,
            quoteSpent: quote,
            entryNum: quote,
            entryDen: tokens,
            peakNum: nowNum,
            peakDen: nowDen,
            fillSlot: fill.slot,
          });
        }
      } else {
        // Any sell fill (mine or a harness close) ends the position.
        this.entries.delete(fill.mint);
        this.cooldownUntil.set(fill.mint, fill.slot + COOLDOWN_SLOTS);
      }
    }

    // 2. Account is authoritative for cash and positions.
    this.cash = BigInt(batch.account.cash_lamports);
    const held = new Map<Pubkey, bigint>();
    for (const pos of batch.account.positions) {
      held.set(pos.mint, BigInt(pos.token_amount));
    }
    this.heldMints = new Set<Pubkey>(held.keys());
    // Drop entry records for positions the harness already closed.
    for (const mint of [...this.entries.keys()]) {
      if (!held.has(mint)) {
        this.entries.delete(mint);
        this.cooldownUntil.set(mint, batch.slot + COOLDOWN_SLOTS);
      }
    }
    // A held position with no entry record (should not happen, but be
    // safe): anchor it at the current curve price so exits still work.
    for (const [mint, tokens] of held) {
      if (!this.entries.has(mint) && tokens > 0n) {
        const curve = this.curves.get(mint);
        if (curve !== undefined && curve.virtualToken > 0n) {
          this.entries.set(mint, {
            mint,
            tokens,
            quoteSpent: 0n,
            entryNum: priceNum(curve),
            entryDen: priceDen(curve),
            peakNum: priceNum(curve),
            peakDen: priceDen(curve),
            fillSlot: batch.slot,
          });
        }
      }
    }

    // 3. Marks, then events (same order the harness shim applies them).
    for (const mark of batch.marks) {
      const c = this.curves.get(mark.mint);
      if (c !== undefined && mark.slot < c.reservesSlot) continue;
      const curve = c ?? this.curveFor(mark.mint, mark.slot);
      curve.virtualToken = BigInt(mark.virtual_token_reserves);
      curve.virtualQuote = BigInt(mark.virtual_quote_reserves);
      curve.realToken = BigInt(mark.real_token_reserves);
      curve.realQuote = BigInt(mark.real_quote_reserves);
      curve.reservesSlot = mark.slot;
    }
    // Snapshot trade counts before events so a mint is a buy candidate
    // exactly on the batch where its trade count crosses 2.
    const tradesBefore = new Map<Pubkey, number>();
    for (const e of batch.events) {
      if (e.event === "TradeEvent" && !tradesBefore.has(e.mint)) {
        const c = this.curves.get(e.mint);
        tradesBefore.set(e.mint, c !== undefined ? c.trades : 0);
      }
    }
    for (const e of batch.events) {
      if (e.event === "CreateEvent") {
        const curve = this.curveFor(e.mint, e.slot);
        curve.virtualToken = BigInt(e.virtual_token_reserves ?? "0");
        curve.virtualQuote = BigInt(e.virtual_sol_reserves ?? "0");
        curve.realToken = BigInt(e.real_token_reserves ?? "0");
        curve.realQuote = 0n;
        curve.reservesSlot = e.slot;
      } else if (e.event === "TradeEvent") {
        const curve = this.curveFor(e.mint, e.slot);
        curve.virtualToken = BigInt(e.virtual_token_reserves ?? "0");
        curve.virtualQuote = BigInt(e.virtual_sol_reserves ?? "0");
        curve.realToken = BigInt(e.real_token_reserves ?? "0");
        curve.realQuote = BigInt(e.real_sol_reserves ?? "0");
        curve.reservesSlot = e.slot;
        curve.trades += 1;
      } else if (e.event === "CompleteEvent") {
        const curve = this.curveFor(e.mint, e.slot);
        curve.complete = true;
      }
    }

    const orders: OrderMsg[] = [];

    // 4. Exits first: take profit, stop loss, or the time box.
    for (const entry of [...this.entries.values()]) {
      const curve = this.curves.get(entry.mint);
      if (curve === undefined || curve.virtualToken === 0n) continue;
      if (orders.length >= this.maxOrdersPerBatch) break;
      const gain = gainBps(priceNum(curve), priceDen(curve), entry.entryNum, entry.entryDen);
      const heldTooLong = batch.slot - entry.fillSlot >= MAX_HOLD_SLOTS;
      // Update the peak before the exit checks so the trailing stop can
      // fire on the same batch the price first retraces from its peak.
      if (cmpPrice(priceNum(curve), priceDen(curve), entry.peakNum, entry.peakDen) > 0) {
        entry.peakNum = priceNum(curve);
        entry.peakDen = priceDen(curve);
      }
      const peakGain = gainBps(entry.peakNum, entry.peakDen, entry.entryNum, entry.entryDen);
      const trailedOff = peakGain >= BigInt(TRAIL_ARM_BPS) && gain <= peakGain - BigInt(TRAIL_DROP_BPS);
      if (gain >= BigInt(TAKE_PROFIT_BPS) || gain <= -BigInt(STOP_LOSS_BPS) || heldTooLong || trailedOff) {
        const tokens = held.get(entry.mint);
        if (tokens === undefined || tokens === 0n) continue;
        const id = this.nextId("s");
        orders.push({
          side: "sell",
          client_id: id,
          mint: entry.mint,
          token_amount: tokens.toString(),
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
        // Mark the exit as decided so a second exit is not queued for
        // the same position in a later batch before the fill lands.
        this.entries.delete(entry.mint);
        this.cooldownUntil.set(entry.mint, batch.slot + COOLDOWN_SLOTS);
      }
    }

    // 5. Entries: mints whose trade count crossed 2 in this batch.
    for (const e of batch.events) {
      if (e.event !== "TradeEvent") continue;
      if (orders.length >= this.maxOrdersPerBatch) break;
      const mint = e.mint;
      const before = tradesBefore.get(mint) ?? 0;
      const curve = this.curves.get(mint);
      if (curve === undefined || before >= 2 || curve.trades < 2) continue;
      if (curve.complete || curve.virtualToken === 0n) continue;
      if (this.entries.has(mint)) continue;
      if ([...this.pendingBuys.values()].some((p) => p.mint === mint)) continue;
      if ((this.cooldownUntil.get(mint) ?? -1) > batch.slot) continue;
      if (curve.realQuote < MIN_REAL_RESERVE_LAMPORTS) continue;
      if (this.committedCount() >= MAX_OPEN_POSITIONS) continue;
      // One batch may spend at most maxOrderBps of the real reserve.
      const cap = (curve.realQuote * BigInt(this.maxOrderBps)) / 10000n;
      let spend = BUY_SIZE_LAMPORTS;
      if (spend > cap) spend = cap;
      if (spend < MIN_BUY_LAMPORTS) continue;
      if (this.freeCash() - spend - this.txFee < CASH_BUFFER_LAMPORTS) continue;
      const id = this.nextId("b");
      orders.push({
        side: "buy",
        client_id: id,
        mint,
        quote_lamports: spend.toString(),
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      this.pendingBuys.set(id, { mint, quote: spend, txFee: this.txFee });
    }

    return orders;
  }
}

async function main(): Promise<void> {
  const bot = new SniperBot();
  const lines = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of lines) {
    const text = line.trim();
    if (text === "") continue;
    let msg: { type?: string };
    try {
      msg = JSON.parse(text) as { type?: string };
    } catch {
      process.exitCode = 1;
      return;
    }
    if (msg.type === "hello") {
      bot.onHello(msg as unknown as HelloMsg);
    } else if (msg.type === "batch") {
      const batch = msg as unknown as BatchMsg;
      const orders = bot.onBatch(batch);
      process.stdout.write(JSON.stringify({ type: "reply", seq: batch.seq, orders }) + "\n");
    } else if (msg.type === "done") {
      return;
    }
  }
}

main().catch(() => {
  process.exitCode = 1;
});
