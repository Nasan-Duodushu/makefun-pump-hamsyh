// Second-wave confirmation scalper for the pump.fun paper sprint.
//
// Idea: most newborn curves die quietly, and the first vertical candle is
// usually one wallet painting the tape. This bot waits for a second wave:
// a curve that already has real depth, a recent window dominated by buys
// from several distinct wallets, and a price that has climbed a few percent
// without going vertical. It takes a small ticket, then lets a take-profit,
// a hard stop, a trailing give-back and a stall clock decide the exit.
// Everything is deterministic: no clocks, no randomness, only the tape.

import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;

interface Print {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Coin {
  prints: Print[];
  reserveSol: number;
  lastPrice: number;
  entries: number;
  cooldownUntil: number;
  complete: boolean;
}

interface OpenTrade {
  entrySlot: number;
  entryPrice: number;
  peakPnl: number;
  selling: boolean;
}

export interface Params {
  minReserveSol: number;
  maxReserveSol: number;
  minPrints: number;
  window: number;
  minBuyShare: number;
  minBuyers: number;
  maxWhaleShare: number;
  minGain: number;
  maxGain: number;
  ticketReserveShare: number;
  ticketCapSol: number;
  ticketFloorSol: number;
  takeProfit: number;
  stopLoss: number;
  trailArm: number;
  trailGiveBack: number;
  stallSlots: number;
  maxHoldSlots: number;
  cooldownSlots: number;
  maxEntriesPerCoin: number;
  maxEntriesTotal: number;
  slippageBps: number;
}

export const DEFAULT_PARAMS: Params = {
  minReserveSol: 8,
  maxReserveSol: 70,
  minPrints: 24,
  window: 14,
  minBuyShare: 0.78,
  minBuyers: 6,
  maxWhaleShare: 0.38,
  minGain: 0.05,
  maxGain: 0.20,
  ticketReserveShare: 0.008,
  ticketCapSol: 0.3,
  ticketFloorSol: 0.05,
  takeProfit: 0.16,
  stopLoss: -0.065,
  trailArm: 0.05,
  trailGiveBack: 0.035,
  stallSlots: 500,
  maxHoldSlots: 1400,
  cooldownSlots: 2600,
  maxEntriesPerCoin: 2,
  maxEntriesTotal: 35,
  slippageBps: 900,
};

function priceOf(virtualQuote: string, virtualToken: string): number {
  const q = Number(BigInt(virtualQuote)) / LAMPORTS;
  const t = Number(BigInt(virtualToken));
  return t > 0 ? q / t : 0;
}

export function createStrategy(params: Params = DEFAULT_PARAMS) {
  const coins = new Map<string, Coin>();
  const trades = new Map<string, OpenTrade>();
  let entriesTotal = 0;

  function coinFor(mint: string): Coin {
    let coin = coins.get(mint);
    if (!coin) {
      coin = { prints: [], reserveSol: 0, lastPrice: 0, entries: 0, cooldownUntil: 0, complete: false };
      coins.set(mint, coin);
    }
    return coin;
  }

  function ingest(batch: Batch): void {
    for (const event of batch.events) {
      if (event.event === 'CompleteEvent') {
        coinFor(event.mint).complete = true;
        continue;
      }
      if (event.event !== 'TradeEvent') continue;
      const coin = coinFor(event.mint);
      const price = priceOf(event.virtual_quote_reserves, event.virtual_token_reserves);
      coin.reserveSol = Number(BigInt(event.real_quote_reserves)) / LAMPORTS;
      coin.lastPrice = price;
      coin.prints.push({
        slot: event.slot,
        buy: event.is_buy,
        sol: Number(BigInt(event.quote_amount)) / LAMPORTS,
        user: event.user,
        price,
      });
      if (coin.prints.length > 40) coin.prints.splice(0, coin.prints.length - 40);
    }
    for (const fill of batch.fills) {
      if (fill.side === 'sell' && fill.status === 'filled') trades.delete(fill.mint);
      if (fill.side === 'sell' && fill.status !== 'filled') {
        const trade = trades.get(fill.mint);
        if (trade) trade.selling = false;
      }
    }
  }

  function exitReason(trade: OpenTrade, coin: Coin, slot: number): string | null {
    if (coin.lastPrice <= 0 || trade.entryPrice <= 0) return null;
    const pnl = coin.lastPrice / trade.entryPrice - 1;
    if (pnl > trade.peakPnl) trade.peakPnl = pnl;
    if (pnl >= params.takeProfit) return 'take-profit';
    if (pnl <= params.stopLoss) return 'stop-loss';
    if (trade.peakPnl >= params.trailArm && trade.peakPnl - pnl >= params.trailGiveBack) return 'trailing';
    const held = slot - trade.entrySlot;
    if (held >= params.maxHoldSlots) return 'max-hold';
    // A trade that once armed the trail has earned more patience than one
    // that never moved; only the never-moved kind gets stall-clocked out.
    if (held >= params.stallSlots && pnl < 0.01 && trade.peakPnl < params.trailArm) return 'stall';
    return null;
  }

  function entryTicket(coin: Coin, slot: number): number | null {
    if (coin.complete || slot < coin.cooldownUntil) return null;
    if (coin.entries >= params.maxEntriesPerCoin) return null;
    if (entriesTotal >= params.maxEntriesTotal) return null;
    if (coin.reserveSol < params.minReserveSol || coin.reserveSol > params.maxReserveSol) return null;
    if (coin.prints.length < params.minPrints) return null;
    const window = coin.prints.slice(-params.window);
    const last = window[window.length - 1];
    if (!last.buy) return null;
    let buySol = 0;
    let sellSol = 0;
    let biggestBuy = 0;
    const buyers = new Set<string>();
    for (const print of window) {
      if (print.buy) {
        buySol += print.sol;
        buyers.add(print.user);
        if (print.sol > biggestBuy) biggestBuy = print.sol;
      } else {
        sellSol += print.sol;
      }
    }
    const flow = buySol + sellSol;
    if (flow <= 0 || buySol / flow < params.minBuyShare) return null;
    if (buyers.size < params.minBuyers) return null;
    if (buySol > 0 && biggestBuy / buySol > params.maxWhaleShare) return null;
    const anchor = window[0].price;
    if (anchor <= 0) return null;
    const gain = coin.lastPrice / anchor - 1;
    if (gain < params.minGain || gain > params.maxGain) return null;
    const ticket = Math.min(params.ticketCapSol, coin.reserveSol * params.ticketReserveShare);
    return ticket >= params.ticketFloorSol ? ticket : null;
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      ingest(batch);
      const orders: OrderInput[] = [];
      const pendingMints = new Set<string>();
      for (const pending of state.pending.values()) pendingMints.add(pending.order.mint);

      // Exits first: freeing a slot matters more than opening a new one.
      for (const [mint, holding] of state.positions) {
        const coin = coins.get(mint);
        const trade = trades.get(mint);
        if (!coin || !trade || trade.selling || pendingMints.has(mint)) continue;
        if (exitReason(trade, coin, batch.slot) === null) continue;
        trade.selling = true;
        coin.cooldownUntil = batch.slot + params.cooldownSlots;
        orders.push({
          side: 'sell',
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: params.slippageBps,
        });
      }

      const openCount = state.positions.size + pendingMints.size;
      let room = Math.max(0, state.hello.caps.max_open_positions - openCount);
      if (room === 0) return orders;

      // Rank candidates by buy-flow dominance so the strongest tape wins
      // when several coins qualify in the same slot.
      const candidates: Array<{ mint: string; ticket: number; score: number }> = [];
      for (const [mint, coin] of coins) {
        if (state.positions.has(mint) || pendingMints.has(mint) || trades.has(mint)) continue;
        const ticket = entryTicket(coin, batch.slot);
        if (ticket === null) continue;
        const window = coin.prints.slice(-params.window);
        const buySol = window.filter((p) => p.buy).reduce((sum, p) => sum + p.sol, 0);
        const flow = window.reduce((sum, p) => sum + p.sol, 0);
        candidates.push({ mint, ticket, score: flow > 0 ? buySol / flow : 0 });
      }
      candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

      let cash = Number(state.cash) / LAMPORTS;
      for (const candidate of candidates) {
        if (room === 0) break;
        if (candidate.ticket > cash * 0.25) continue;
        const coin = coinFor(candidate.mint);
        coin.entries += 1;
        entriesTotal += 1;
        cash -= candidate.ticket;
        room -= 1;
        trades.set(candidate.mint, {
          entrySlot: batch.slot,
          entryPrice: coin.lastPrice,
          peakPnl: 0,
          selling: false,
        });
        orders.push({
          side: 'buy',
          mint: candidate.mint,
          quote_lamports: BigInt(Math.round(candidate.ticket * LAMPORTS)),
          max_slippage_bps: params.slippageBps,
        });
      }
      return orders;
    },
  };
}
