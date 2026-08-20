import type { Card } from "../../ApiType";

const RANK_CHARS: Record<number, string> = {
  14: "A",
  13: "K",
  12: "Q",
  11: "J",
  10: "T",
  9: "9",
  8: "8",
  7: "7",
  6: "6",
  5: "5",
  4: "4",
  3: "3",
  2: "2",
};

/** Game card -> solver notation ("Ah", "Ts"). */
export function cardToString(card: Card): string {
  // Some decks encode the ace as 1; the solver only knows "A".
  const rank = RANK_CHARS[card.num === 1 ? 14 : card.num];
  if (!rank) throw new Error(`unsupported card rank: ${card.num}`);
  return `${rank}${card.suit.toLowerCase()}`;
}

export function cardsToString(cards: Card[]): string {
  return cards.map(cardToString).join("");
}

/** Solver chips are quoted in the tree's own unit (20 chips per BB in V1). */
export function gameChipsToSolverChips(
  chips: number,
  bbChips: number,
  chipsPerBb: number
): number {
  return Math.round((chips / bbChips) * chipsPerBb);
}

export function solverChipsToGameChips(
  solverChips: number,
  bbChips: number,
  chipsPerBb: number
): number {
  return Math.round((solverChips / chipsPerBb) * bbChips);
}
