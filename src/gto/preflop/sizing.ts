/**
 * Preflop raise sizing, following the sizing notes shipped with
 * GreenCharts2024 (RFI 3bb EP / 2.5bb late; ISO 4bb+1bb IP, 5bb+1bb OOP;
 * OOP 3bet ~4x open, IP 3bet ~3.5x open; 4bet ~2.3x 3bet).
 */

import type { ChartPosition } from "./types";

export function roundBB(x: number): number {
  return Math.round(x * 2) / 2;
}

export function toChips(bb: number, bigBlindChips?: number): number | undefined {
  if (!bigBlindChips || !Number.isFinite(bigBlindChips) || bigBlindChips <= 0) {
    return undefined;
  }
  return Math.round(bb * bigBlindChips);
}

const OOP: ChartPosition[] = ["SB", "BB"];

export function isOOP(position: ChartPosition): boolean {
  return OOP.includes(position);
}

/**
 * Raise-first-in size in bb.
 *
 * `playerCount` exists for one case: heads-up. The button posts the small
 * blind there, so `chartPositionByActionOrder` hands it the SB chart — but
 * GreenCharts2024 is a 6-max pack and its SB is the seat that will be OUT of
 * position after the flop, which is why that chart opens 3bb. Heads-up the
 * same seat is the button and plays every street IN position, so it is a
 * different spot wearing the same chart key.
 *
 * 2.5bb is also the line the solve library was computed on (S1/S2/S3 all start
 * "SB open 2.5x"), so a 3bb open puts every heads-up pot outside the SPR gate:
 * 6bb instead of the solved 5bb, and — because the 3bet is 4x the open — 24bb
 * instead of 20bb in a 3bet pot. The whole table then falls back to the
 * heuristic engine with nothing in the log to say why.
 *
 * Six-max blind-versus-blind keeps 3bb: that one really is the charted spot.
 */
export function rfiSizeBB(position: ChartPosition, playerCount?: number): number {
  if (position === "SB" && playerCount === 2) return 2.5;
  switch (position) {
    case "CO":
    case "BTN":
      return 2.5;
    default:
      return 3;
  }
}

/** Isolation-raise size over limpers in bb. */
export function isoSizeBB(position: ChartPosition, limpers: number): number {
  const base = isOOP(position) ? 5 : 4;
  return base + Math.max(0, Math.floor(limpers));
}

/** 3bet size (total raise-to) in bb. */
export function threeBetSizeBB(
  openSizeBB: number,
  callers: number,
  position: ChartPosition
): number {
  const base = isOOP(position) ? openSizeBB * 4 : openSizeBB * 3.5;
  const min = isOOP(position) ? 10 : 9;
  return Math.max(min, roundBB(base + Math.max(0, Math.floor(callers))));
}

/** 4bet size (total raise-to) in bb. */
export function fourBetSizeBB(threeBetSizeBB_: number): number {
  return roundBB(threeBetSizeBB_ * 2.3);
}

/** Chips already committed preflop as blinds. */
export function investedBB(position: ChartPosition): number {
  if (position === "BB") return 1;
  if (position === "SB") return 0.5;
  return 0;
}
