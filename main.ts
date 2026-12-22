// Breadth-gated momentum + dip sleeve for agent-fun/bars-replay/v1.
//
// The hello message names the universe and caps; each batch carries the
// latest bar for every symbol plus the account. We answer every batch
// with orders (possibly none). Orders decided on one bar fill at the
// next bar's open, so all signals use closes up to and including the
// current bar only.
//
// Design notes from dev-window testing (136 hourly bars, a broad
// downtrend where buy-and-hold loses about 8.6%):
//  - Churn is the enemy: fees plus slippage cost 15 bps a side, so the
//    bot only switches regime at decision points (age 3/6/9, then
//    every 6 bars), holds a regime at least 18 bars, and rotates
//    names at most every 12 bars, only replacing broken incumbents.
//  - Momentum entry needs breadth confirmation (at least 5 of 7
//    symbols up over 12h, 3 of 7 over 6h) AND must not chase an
//    extended move: if the universe is already up 2%+ over 12h the
//    entry waits for a pullback. Picks are the top-3 by a
//    volatility-normalised 3/6/12/24h return blend, each above its
//    24h EMA with a positive 12h return, capped at 24% weight.
//  - Early probe: in the first 12 bars, a broad 3h rise (5 of 7 up,
//    universe +1% on average) deploys across all risers at once, so
//    an opening uptrend is not missed while waiting for 12h history.
//  - Exit: breadth collapse (under 2 of 7 up over 12h, or 2 of 7 over
//    6h with the universe down 0.8%+) after the minimum hold, or an
//    8% take-profit on the sleeve. In a broad downtrend the gate
//    simply stays shut and capital sits in cash.
//  - Dip sleeve: a symbol down 3.5%+ over 3h, 1.2%+ below its 12h
//    EMA, stabilising for two bars, while at least 2 of 7 symbols
//    rise over 6h, gets an 8% counter-trend position for up to 6
//    bars, exited on a 1.5% bounce or a 2% stop, with an 18-bar
//    cooldown per symbol.
//  - A late fallback sleeve guarantees the minimum-trades guardrail
//    if the gates never opened.
//
// Buys are limited to cash held before sells in the same reply,
// because sell proceeds never fund a same-reply buy.

import { createInterface } from 'node:readline';

const GATE_12H = 0.71;       // breadth of 12h risers to open momentum
const GATE_6H = 0.43;        // breadth of 6h risers to open momentum
const GATE_3H = 0.86;        // strong 3h breadth opens it slightly early
const EXIT_12H = 0.15;       // breadth collapse that closes the sleeve
const EXIT_6H = 0.29;
const EXIT_AVG6 = -0.008;
const EXT_CAP_12 = 0.02;     // do not chase: universe 12h gain cap
const EXT_CAP_6 = 0.03;
const TOP_K = 3;
const CAP_W = 0.24;
const INVEST = 0.96;
const PROBE_BREADTH = 0.71;
const PROBE_AVG = 0.01;
const COOLDOWN = 6;          // bars in cash before re-entry
const MIN_HOLD = 18;         // bars invested before a breadth exit
const ROTATE = 12;           // bars between name rotations
const TAKE_PROFIT = 0.08;
const DIP_W = 0.08;
const DIP_DROP = 0.035;
const DIP_BELOW = 0.012;
const DIP_STAB = -0.001;
const DIP_HOLD = 6;
const DIP_TP = 0.015;
const DIP_SL = 0.02;
const DIP_COOL = 18;
const DIP_BREADTH = 0.29;
const BAND = 0.03;
const SLIPPAGE_BPS = 600;
const MIN_TRADE_FRAC = 0.005;

type Meta = { symbol: string; price_scale: number; qty_scale: number };
type Order = {
  side: string; client_id: string; symbol: string;
  notional_quote_units?: string; qty?: string; max_slippage_bps: number;
};

class Bot {
  hello: any;
  symbols: string[];
  meta: Map<string, Meta>;
  quoteScale: number;
  warmup: number;
  closes: Map<string, number[]>;
  cash: bigint;
  equity: bigint;
  positions: Map<string, bigint>;
  mode: string;
  picks: string[];
  lastSwitch: number;
  lastRotate: number;
  entryEquity: number;
  dipUntil: Map<string, number>;
  dipEntry: Map<string, number>;
  dipCool: Map<string, number>;
  ordersSent: number;
  nextId: number;

  constructor(hello: any) {
    this.hello = hello;
    this.symbols = hello.symbols.map((s: Meta) => s.symbol);
    this.meta = new Map(hello.symbols.map((s: Meta) => [s.symbol, s]));
    this.quoteScale = hello.capital.quote_scale;
    this.warmup = hello.warmup_bars ?? 0;
    this.closes = new Map(this.symbols.map((s) => [s, [] as number[]]));
    this.cash = BigInt(hello.capital.quote_units);
    this.equity = this.cash;
    this.positions = new Map();
    this.mode = 'cash';
    this.picks = [];
    this.lastSwitch = -99;
    this.lastRotate = -99;
    this.entryEquity = Number(this.equity);
    this.dipUntil = new Map();
    this.dipEntry = new Map();
    this.dipCool = new Map();
    this.ordersSent = 0;
    this.nextId = 1;
  }

  value(symbol: string, qty: bigint): bigint {
    const c = this.closes.get(symbol)!;
    if (qty <= 0n || c.length === 0) return 0n;
    const m = this.meta.get(symbol)!;
    const price = BigInt(Math.round(c[c.length - 1]));
    return (qty * price * 10n ** BigInt(this.quoteScale)) /
      10n ** BigInt(m.qty_scale + m.price_scale);
  }

  qtyForValue(symbol: string, quoteUnits: bigint): bigint {
    const m = this.meta.get(symbol)!;
    const c = this.closes.get(symbol)!;
    const price = BigInt(Math.round(c[c.length - 1]));
    return (quoteUnits * 10n ** BigInt(m.qty_scale + m.price_scale)) /
      (price * 10n ** BigInt(this.quoteScale));
  }

  heldValue(symbol: string): bigint {
    return this.value(symbol, this.positions.get(symbol) ?? 0n);
  }

  ret(symbol: string, hours: number, age: number): number | null {
    const c = this.closes.get(symbol)!;
    if (age < hours || c.length <= hours) return null;
    return c[c.length - 1] / c[c.length - 1 - hours] - 1;
  }

  ema(symbol: string, hours: number): number {
    const c = this.closes.get(symbol)!;
    const k = 2 / (hours + 1);
    let e = c[0];
    for (let i = 1; i < c.length; i++) e = c[i] * k + e * (1 - k);
    return e;
  }

  breadth(hours: number, age: number): number {
    const vals = this.symbols
      .map((s) => this.ret(s, hours, age))
      .filter((v): v is number => v !== null);
    if (vals.length === 0) return 0;
    return vals.filter((v) => v > 0).length / vals.length;
  }

  avgRet(hours: number, age: number): number {
    const vals = this.symbols
      .map((s) => this.ret(s, hours, age))
      .filter((v): v is number => v !== null);
    if (vals.length === 0) return 0;
    return vals.reduce((a, b) => a + b, 0) / vals.length;
  }

  score(symbol: string, age: number): number | null {
    const r3 = this.ret(symbol, 3, age);
    const r6 = this.ret(symbol, 6, age);
    const r12 = this.ret(symbol, 12, age);
    const r24 = this.ret(symbol, 24, age);
    if (r3 === null || r6 === null) return null;
    const c = this.closes.get(symbol)!;
    const rets: number[] = [];
    for (let i = Math.max(1, c.length - 24); i < c.length; i++) {
      rets.push(c[i] / c[i - 1] - 1);
    }
    let vol = 0.01;
    if (rets.length > 2) {
      const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
      vol = Math.sqrt(rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length);
    }
    vol = Math.max(vol, 0.002);
    return (0.3 * r3 + 0.6 * r6 + 1.0 * (r12 ?? r6) + 0.7 * (r24 ?? r12 ?? r6)) / vol;
  }

  eligible(age: number): string[] {
    const scored = new Map<string, number>();
    for (const s of this.symbols) {
      const v = this.score(s, age);
      if (v !== null) scored.set(s, v);
    }
    return [...scored.keys()]
      .sort((a, b) => scored.get(b)! - scored.get(a)!)
      .filter((s) => scored.get(s)! > 0 &&
        this.closes.get(s)![this.closes.get(s)!.length - 1] > this.ema(s, 24) &&
        (this.ret(s, 12, age) ?? -1) > 0);
  }

  order(side: string, symbol: string, amount: bigint): Order {
    const cid = 'o' + this.nextId++;
    const o: Order = { side, client_id: cid, symbol, max_slippage_bps: SLIPPAGE_BPS };
    if (side === 'buy') o.notional_quote_units = amount.toString();
    else o.qty = amount.toString();
    return o;
  }

  onBatch(batch: any): Order[] {
    const seq: number = batch.seq;
    for (const bar of batch.bars) {
      const c = this.closes.get(bar.symbol);
      if (c) c.push(Number(bar.c));
    }
    this.cash = BigInt(batch.account.cash_quote_units);
    this.equity = BigInt(batch.account.equity_quote_units);
    this.positions = new Map(
      batch.account.positions.map((p: any) => [p.symbol, BigInt(p.qty)]));
    const age = seq - this.warmup;
    if (age < 0 || this.equity <= 0n) return [];
    const equityNum = Number(this.equity);

    const b3 = this.breadth(3, age);
    const b6 = this.breadth(6, age);
    const b12 = this.breadth(12, age);
    let event = false;

    // Take-profit on the momentum sleeve, checked every bar.
    if (this.mode === 'invested' && age - this.lastSwitch >= 3 &&
        equityNum > this.entryEquity * (1 + TAKE_PROFIT)) {
      this.mode = 'cash';
      this.picks = [];
      this.lastSwitch = age;
      event = true;
    }

    const decision = age === 3 || age === 6 || age === 9 ||
      (age >= 12 && age % 6 === 0);
    if (decision && this.mode === 'cash' && age - this.lastSwitch >= COOLDOWN) {
      let enter = false;
      let probe = false;
      if (age < 12) {
        enter = b3 >= PROBE_BREADTH && this.avgRet(3, age) > PROBE_AVG;
        probe = true;
      } else {
        enter = ((b12 >= GATE_12H && b6 >= GATE_6H) ||
          (b3 >= GATE_3H && b6 >= GATE_6H && b12 >= GATE_12H - 0.15)) &&
          this.avgRet(12, age) < EXT_CAP_12 && this.avgRet(6, age) < EXT_CAP_6;
      }
      if (enter) {
        const cand = probe
          ? this.symbols.slice()
              .sort((a, b) => (this.ret(b, 3, age) ?? 0) - (this.ret(a, 3, age) ?? 0))
              .filter((s) => (this.ret(s, 3, age) ?? 0) > 0)
          : this.eligible(age);
        const picks = cand.slice(0, probe ? this.symbols.length : TOP_K);
        if (picks.length >= 2) {
          this.mode = 'invested';
          this.picks = picks;
          this.lastSwitch = age;
          this.lastRotate = age;
          this.entryEquity = equityNum;
          event = true;
        }
      }
    } else if (decision && this.mode === 'invested' &&
               age - this.lastSwitch >= MIN_HOLD) {
      const weak = (age >= 12 && b12 < EXIT_12H) ||
        (b6 <= EXIT_6H && this.avgRet(6, age) < EXIT_AVG6);
      if (weak) {
        this.mode = 'cash';
        this.picks = [];
        this.lastSwitch = age;
        event = true;
      } else if (age - this.lastRotate >= ROTATE) {
        const elig = this.eligible(age);
        if (elig.length > 0) {
          const keep = this.picks.filter((s) => elig.includes(s));
          for (const s of elig) {
            if (keep.length >= TOP_K) break;
            if (!keep.includes(s)) keep.push(s);
          }
          const next = keep.slice(0, TOP_K);
          if (next.join() !== this.picks.join()) {
            this.picks = next;
            event = true;
          }
          this.lastRotate = age;
        }
      }
    }

    // Fallback sleeve: guarantee the minimum-trades guardrail.
    let fbPicks: string[] = [];
    if (this.mode === 'cash' && age >= 48 && age % 6 === 0 &&
        this.ordersSent < 10) {
      fbPicks = this.symbols.slice()
        .sort((a, b) => (this.ret(b, 6, age) ?? 0) - (this.ret(a, 6, age) ?? 0))
        .slice(0, 2);
      event = true;
    }

    // Dip sleeve overlay.
    const dipTarget = new Map<string, number>();
    let dipEvent = false;
    for (const s of this.symbols) {
      const r3 = this.ret(s, 3, age);
      const c = this.closes.get(s)!;
      if (r3 === null || age < 3 || c.length < 3) continue;
      if (this.dipUntil.has(s)) {
        if (age < this.dipUntil.get(s)!) {
          const cur = c[c.length - 1] / this.dipEntry.get(s)! - 1;
          if (cur > DIP_TP || cur < -DIP_SL) {
            this.dipUntil.delete(s);
            this.dipCool.set(s, age + DIP_COOL);
            dipEvent = true;
          } else {
            dipTarget.set(s, DIP_W);
            continue;
          }
        } else {
          this.dipUntil.delete(s);
          this.dipCool.set(s, age + DIP_COOL);
          dipEvent = true;
        }
      }
      const last = c[c.length - 1] / c[c.length - 2] - 1;
      const prev = c[c.length - 2] / c[c.length - 3] - 1;
      if (age >= (this.dipCool.get(s) ?? 0) && r3 < -DIP_DROP &&
          c[c.length - 1] < this.ema(s, 12) * (1 - DIP_BELOW) &&
          last > DIP_STAB && prev > DIP_STAB && b6 >= DIP_BREADTH) {
        dipTarget.set(s, DIP_W);
        this.dipUntil.set(s, age + DIP_HOLD);
        this.dipEntry.set(s, c[c.length - 1]);
        dipEvent = true;
      }
    }

    if (!event && !dipEvent) return [];

    const target = new Map(this.symbols.map((s) => [s, 0]));
    if (this.mode === 'invested' && this.picks.length > 0) {
      const w = Math.min(CAP_W, INVEST / this.picks.length);
      for (const s of this.picks) target.set(s, w);
    }
    for (const s of fbPicks) target.set(s, Math.max(target.get(s)!, 0.06));
    for (const [s, w] of dipTarget) target.set(s, Math.max(target.get(s)!, w));

    const deltas = new Map<string, bigint>();
    for (const s of this.symbols) {
      if (this.closes.get(s)!.length === 0) continue;
      deltas.set(s, BigInt(Math.round(target.get(s)! * equityNum)) - this.heldValue(s));
    }

    const orders: Order[] = [];
    const minTrade = BigInt(Math.max(
      Math.round(MIN_TRADE_FRAC * equityNum),
      Number(this.hello.fees.min_notional_quote_units)));
    for (const s of this.symbols) {
      const d = deltas.get(s) ?? 0n;
      const held = this.positions.get(s) ?? 0n;
      if (Number(d) < -BAND * equityNum && held > 0n) {
        const want = this.qtyForValue(s, -d);
        const qty = held < want ? held : want;
        if (qty > 0n && this.value(s, qty) >= minTrade) {
          orders.push(this.order('sell', s, qty));
        }
      }
    }
    let spent = 0n;
    const maxWeight = (BigInt(this.hello.caps.max_weight_bps) * this.equity) / 10000n;
    const cashCap = (this.cash * 98n) / 100n;
    for (const s of this.symbols) {
      const d = deltas.get(s) ?? 0n;
      if (Number(d) > BAND * equityNum) {
        const room = maxWeight - this.heldValue(s);
        let buy = d < room ? d : room;
        const left = cashCap - spent;
        if (buy > left) buy = left;
        if (buy >= minTrade) {
          orders.push(this.order('buy', s, buy));
          spent += buy;
        }
      }
    }
    const capped = orders.slice(0, this.hello.caps.max_orders_per_bar);
    this.ordersSent += capped.length;
    return capped;
  }
}

let bot: Bot | null = null;
const rl = createInterface({ input: process.stdin });
rl.on('line', (line: string) => {
  const text = line.trim();
  if (!text) return;
  const msg = JSON.parse(text);
  if (msg.type === 'hello') {
    bot = new Bot(msg);
  } else if (msg.type === 'batch' && bot) {
    const orders = bot.onBatch(msg);
    process.stdout.write(JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n');
  } else if (msg.type === 'done') {
    process.exit(0);
  }
});
