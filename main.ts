// Pump.fun 6H paper sprint bot (agent-fun/replay/v2), zero dependencies.
// Strategy: small dip-buying tickets on bonding curves with proven real SOL
// reserves after a deep pullback from their recent peak, only once buy flow
// is returning and the slide has flattened. Winners are left to run behind a
// trailing exit; losers are cut by stop-loss, stale and hard time exits.
// Deterministic: no clock, no randomness, no environment reads.

const LAMPORTS = 1_000_000_000n;

interface CurveInfo {
  mint: string;
  createdSlot: number;
  firstSlot: number;
  lastSlot: number;
  vSol: bigint;
  vTok: bigint;
  realSol: bigint;
  trades: number;
  complete: boolean;
  // rolling flow window (ring of recent trade summaries)
  flow: { slot: number; buy: boolean; sol: bigint; user: string }[];
  priceHist: { slot: number; price: number }[];
  lastPrice: number;
  peakRealSol: bigint;
}

interface HeldInfo {
  entrySlot: number;
  entryPrice: number;
  peakPrice: number;
  cost: bigint;
  tokens: bigint;
}

const curves = new Map<string, CurveInfo>();
const held = new Map<string, HeldInfo>();
const pendingBuy = new Set<string>();
const pendingSell = new Set<string>();
const tradedMints = new Set<string>();
const cooldownUntil = new Map<string, number>();

let capital = 10n * LAMPORTS;
let cash = capital;
let maxOpen = 5;
let maxOrderBps = 100n;
let maxOrdersPerBatch = 16;
let firstSlot = -1;
let orderSeq = 0;
let realizedApprox = 0n;
let lastEntrySlot = -100000;

function priceOf(c: CurveInfo): number {
  if (c.vTok === 0n) return 0;
  // SOL per token, scaled to keep float precision comfortable
  return Number(c.vSol) / Number(c.vTok);
}

function getCurve(mint: string, slot: number): CurveInfo {
  let c = curves.get(mint);
  if (!c) {
    c = {
      mint, createdSlot: slot, firstSlot: slot, lastSlot: slot,
      vSol: 0n, vTok: 0n, realSol: 0n, trades: 0, complete: false,
      flow: [], priceHist: [], lastPrice: 0, peakRealSol: 0n,
    };
    curves.set(mint, c);
  }
  return c;
}

function notePrice(c: CurveInfo, slot: number): void {
  const p = priceOf(c);
  if (p <= 0) return;
  c.lastPrice = p;
  const h = c.priceHist;
  if (h.length === 0 || slot - h[h.length - 1].slot >= 10) {
    h.push({ slot, price: p });
    if (h.length > 240) h.shift();
  }
  if (c.realSol > c.peakRealSol) c.peakRealSol = c.realSol;
}

function priceAgo(c: CurveInfo, slot: number, back: number): number {
  const target = slot - back;
  let best = 0;
  for (const pt of c.priceHist) {
    if (pt.slot <= target) best = pt.price;
    else break;
  }
  return best;
}

interface FlowStats { buySol: bigint; sellSol: bigint; buys: number; sells: number; buyers: number }

function flowStats(c: CurveInfo, slot: number, window: number): FlowStats {
  let buySol = 0n, sellSol = 0n, buys = 0, sells = 0;
  const users = new Set<string>();
  for (const f of c.flow) {
    if (slot - f.slot > window) continue;
    if (f.buy) { buySol += f.sol; buys++; users.add(f.user); }
    else { sellSol += f.sol; sells++; }
  }
  return { buySol, sellSol, buys, sells, buyers: users.size };
}

function applyEvent(e: any, slot: number): void {
  if (e.event === 'CreateEvent') {
    const c = getCurve(e.mint, slot);
    c.createdSlot = slot;
    c.vSol = BigInt(e.virtual_quote_reserves ?? e.virtual_sol_reserves ?? '0');
    c.vTok = BigInt(e.virtual_token_reserves ?? '0');
    c.realSol = 0n;
    c.lastSlot = slot;
    notePrice(c, slot);
  } else if (e.event === 'TradeEvent') {
    const c = getCurve(e.mint, slot);
    c.vSol = BigInt(e.virtual_quote_reserves ?? e.virtual_sol_reserves ?? '0');
    c.vTok = BigInt(e.virtual_token_reserves ?? '0');
    c.realSol = BigInt(e.real_quote_reserves ?? e.real_sol_reserves ?? '0');
    c.lastSlot = slot;
    c.trades++;
    c.flow.push({
      slot,
      buy: !!e.is_buy,
      sol: BigInt(e.quote_amount ?? e.sol_amount ?? '0'),
      user: String(e.user ?? ''),
    });
    if (c.flow.length > 160) c.flow.splice(0, c.flow.length - 160);
    notePrice(c, slot);
  } else if (e.event === 'CompleteEvent') {
    const c = getCurve(e.mint, slot);
    c.complete = true;
    c.lastSlot = slot;
  }
}

function decide(slot: number): any[] {
  const orders: any[] = [];
  const push = (o: any) => { if (orders.length < maxOrdersPerBatch) orders.push(o); };

  // ---- exits first: free slots and cash before considering entries ----
  for (const [mint, h] of [...held.entries()]) {
    if (pendingSell.has(mint)) continue;
    const c = curves.get(mint);
    if (!c || c.complete || h.tokens === 0n) continue;
    const p = c.lastPrice;
    if (p <= 0 || h.entryPrice <= 0) continue;
    if (p > h.peakPrice) h.peakPrice = p;
    const gain = p / h.entryPrice - 1;
    const fromPeak = p / h.peakPrice - 1;
    const age = slot - h.entrySlot;
    const flow = flowStats(c, slot, 120);
    const sellPressure = flow.sellSol > flow.buySol && flow.sells >= 3;
    let sell = false;
    if (gain >= 1.10) sell = true;                        // rare runner: bank it
    else if (h.peakPrice / h.entryPrice - 1 >= 0.35 && fromPeak <= -0.18) sell = true; // trailing
    else if (gain <= -0.16) sell = true;                  // stop loss
    else if (age >= 900 && gain < 0.03) sell = true;      // stale, rotate
    else if (age >= 3600) sell = true;                    // hard time exit
    else if (age >= 200 && sellPressure && gain < 0.02) sell = true; // flow flipped
    else if (c.peakRealSol > 0n && c.realSol * 100n < c.peakRealSol * 55n && age >= 60) sell = true; // liquidity draining
    if (sell) {
      push({
        side: 'sell', client_id: `s${++orderSeq}`, mint,
        token_amount: h.tokens.toString(), max_slippage_bps: 900,
      });
      pendingSell.add(mint);
      cooldownUntil.set(mint, slot + 1500);
    }
  }

  // ---- entries: confirmed momentum, real liquidity, not already extended ----
  const openCount = held.size + pendingBuy.size;
  const slotsLeft = Math.min(maxOpen - openCount, 1); // one fresh buy per batch
  if (slotsLeft <= 0) return orders;
  // Fee discipline: curve fees plus tx fees cost ~2.7% a round trip, so
  // entries are spaced out and only the strongest confirmed move is taken.
  // 900 slots keeps at most ~60 entries in a 6h window while leaving
  // comfortable headroom over the 20-coin round-trip guardrail.
  if (slot - lastEntrySlot < 900) return orders;

  const elapsed = firstSlot >= 0 ? slot - firstSlot : 0;
  // Guardrail needs >=20 round trips; if we are behind pace, loosen up.
  const behindPace = tradedMints.size < 20 && elapsed > 12000;
  const minBuyShare = behindPace ? 0.52 : 0.62;
  const minTrades = behindPace ? 10 : 20;

  interface Cand { c: CurveInfo; score: number; size: bigint }
  const cands: Cand[] = [];
  for (const c of curves.values()) {
    if (c.complete || held.has(c.mint) || pendingBuy.has(c.mint)) continue;
    if ((cooldownUntil.get(c.mint) ?? 0) > slot) continue;
    if (slot - c.lastSlot > 90) continue;                 // dead / illiquid
    if (c.trades < minTrades) continue;
    const reserveSol = Number(c.realSol) / 1e9;
    if (reserveSol < 6 || reserveSol > 75) continue;      // proven liquidity only
    const age = slot - c.createdSlot;
    if (age < 300 || age > 30000) continue;
    const flow = flowStats(c, slot, 240);
    const total = flow.buySol + flow.sellSol;
    if (total === 0n) continue;
    const buyShare = Number(flow.buySol) / Number(total);
    if (buyShare < minBuyShare || flow.buys < 5 || flow.buyers < 4) continue;
    if (flow.buySol < LAMPORTS / 2n) continue;            // buyers are actually returning
    // Dip-buying: chasing confirmed momentum bought local tops in testing,
    // so instead require a deep pullback from the recent peak with the
    // short-term slide already flattening.
    let peak = 0;
    for (const pt of c.priceHist) if (pt.price > peak) peak = pt.price;
    if (peak <= 0) continue;
    const dip = c.lastPrice / peak - 1;
    if (dip > -0.25 || dip < -0.60) continue;
    const past = priceAgo(c, slot, 120);
    if (past <= 0) continue;
    const run = c.lastPrice / past - 1;
    if (run < -0.06 || run > 0.25) continue;              // stabilising, not still falling
    const cap = (c.realSol * maxOrderBps) / 10000n;
    // Size by conviction and by how the session is going: press when ahead,
    // shrink after realized losses so drawdown stays far from the 50% cap.
    // Testing showed no reliable long-only edge at size on this template:
    // most curves decay and fees compound. So tickets stay small (0.06 SOL,
    // still 6x the guardrail minimum) and the payoff comes from the rare
    // runner the trailing exit lets run, not from churn.
    let target = (5n * LAMPORTS) / 100n;
    if (realizedApprox > LAMPORTS / 2n) target = LAMPORTS / 10n;
    if (buyShare >= 0.75 && flow.buyers >= 8) target = (target * 15n) / 10n;
    let size = target;
    const capUse = (cap * 95n) / 100n;
    if (size > capUse) size = capUse;
    if (size < LAMPORTS / 50n) continue;                  // below 0.02 SOL: fees eat it
    if (size > cash / 3n) size = cash / 3n;
    if (size < LAMPORTS / 50n) continue;
    const flowSol = Number(flow.buySol) / 1e9;
    const score =
      buyShare * 2 - dip + Math.min(flowSol, 6) * 0.12 +
      Math.min(flow.buyers, 12) * 0.03 - Math.max(0, reserveSol - 40) * 0.004;
    cands.push({ c, score, size });
  }
  cands.sort((a, b) => b.score - a.score || (a.c.mint < b.c.mint ? -1 : 1));

  let spent = 0n;
  for (const cand of cands.slice(0, slotsLeft)) {
    if (cand.size + spent > cash - LAMPORTS / 10n) continue;
    push({
      side: 'buy', client_id: `b${++orderSeq}`, mint: cand.c.mint,
      quote_lamports: cand.size.toString(), max_slippage_bps: 700,
    });
    pendingBuy.add(cand.c.mint);
    lastEntrySlot = slot;
    spent += cand.size;
    // provisional entry marker; refined when the position shows in account
    held.set(cand.c.mint, {
      entrySlot: slot, entryPrice: cand.c.lastPrice,
      peakPrice: cand.c.lastPrice, cost: cand.size, tokens: 0n,
    });
  }
  return orders;
}

function syncAccount(account: any, slot: number): void {
  if (!account) return;
  cash = BigInt(account.cash_lamports ?? '0');
  const seen = new Set<string>();
  for (const p of account.positions ?? []) {
    const tokens = BigInt(p.token_amount ?? '0');
    if (tokens === 0n) continue;
    seen.add(p.mint);
    const h = held.get(p.mint);
    if (h) {
      h.tokens = tokens;
      h.cost = BigInt(p.cost_lamports ?? h.cost.toString());
    } else {
      const c = curves.get(p.mint);
      held.set(p.mint, {
        entrySlot: slot, entryPrice: c?.lastPrice ?? 0,
        peakPrice: c?.lastPrice ?? 0,
        cost: BigInt(p.cost_lamports ?? '0'), tokens,
      });
    }
  }
  for (const mint of [...held.keys()]) {
    if (!seen.has(mint) && !pendingBuy.has(mint)) held.delete(mint);
  }
}

function applyFills(fills: any[]): void {
  for (const f of fills ?? []) {
    if (f.side === 'buy') {
      pendingBuy.delete(f.mint);
      if (f.status === 'filled') tradedMints.add(f.mint);
      else if (!held.get(f.mint)?.tokens) held.delete(f.mint);
    } else {
      pendingSell.delete(f.mint);
      if (f.status === 'filled') {
        const h = held.get(f.mint);
        if (h) realizedApprox += BigInt(f.quote_lamports ?? '0') - h.cost;
        held.delete(f.mint);
      }
    }
  }
}

async function main(): Promise<void> {
  const decoder = new TextDecoder();
  let buf = '';
  for await (const chunk of process.stdin) {
    buf += decoder.decode(chunk as Uint8Array, { stream: true });
    let nl: number;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.type === 'hello') {
        capital = BigInt(msg.capital?.lamports ?? capital.toString());
        cash = capital;
        maxOpen = msg.caps?.max_open_positions ?? maxOpen;
        maxOrderBps = BigInt(msg.caps?.max_order_bps_of_real_reserve ?? 100);
        maxOrdersPerBatch = msg.caps?.max_orders_per_batch ?? maxOrdersPerBatch;
      } else if (msg.type === 'batch') {
        const slot: number = msg.slot;
        if (firstSlot < 0) firstSlot = slot;
        applyFills(msg.fills ?? []);
        for (const m of msg.marks ?? []) {
          const c = getCurve(m.mint, slot);
          c.vSol = BigInt(m.virtual_quote_reserves ?? '0');
          c.vTok = BigInt(m.virtual_token_reserves ?? '0');
          c.realSol = BigInt(m.real_quote_reserves ?? '0');
          c.lastSlot = Math.max(c.lastSlot, m.slot ?? slot);
          notePrice(c, slot);
        }
        for (const e of msg.events ?? []) applyEvent(e, e.slot ?? slot);
        syncAccount(msg.account, slot);
        // Bound memory over a 6h window: forget long-dead curves we do not hold.
        if (msg.seq % 2000 === 1999) {
          for (const [mint, c] of curves) {
            if (!held.has(mint) && slot - c.lastSlot > 6000) curves.delete(mint);
          }
        }
        const orders = decide(slot);
        process.stdout.write(JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n');
      } else if (msg.type === 'done') {
        return;
      }
    }
  }
}

await main();
