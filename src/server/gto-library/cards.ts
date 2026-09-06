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

const SUIT_ORDER = "cdhs";

/**
 * Apply the library's suit permutation (`perm[original] = canonical`, from
 * the `weights` op) to a solver-notation card, e.g. "Ah" -> "Ac". Anything
 * combined with canonical-space weights — turn, river, hero's hand — has to go
 * through the same permutation the flop went through.
 */
export function permuteCardString(card: string, perm: number[]): string {
  const suit = SUIT_ORDER.indexOf(card[1].toLowerCase());
  if (suit < 0 || perm.length !== 4) return card;
  return `${card[0]}${SUIT_ORDER[perm[suit]]}`;
}

/**
 * Solver chips are quoted in the tree's own unit (20 chips per BB in V1).
 *
 * `potScale` is `solved starting pot / observed starting pot`, both in bb. It
 * is 1 whenever the live pot equals the one the scenario was solved at, which
 * is the only case the ±10% SPR gate currently admits — so passing it changes
 * nothing today and matters the moment that gate is widened.
 *
 * Why it is needed at all: a bet menu is quoted as **pot fractions**, not as
 * big blinds. Converting by bb alone reads the tree's `Bet(132)` in an S2 pot
 * (solved at 20bb) as 6.6bb, but 132 solver chips is 33% of the solved pot and
 * 33% of a real 24bb pot is 7.9bb. Every returned size would be 17% short, and
 * on the way in a real 33%-pot bet would land nearer the 66% branch than the
 * 33% one. LIBRARY_V1 §9.4 records this as a known gap to close before the
 * band is loosened.
 */
export function gameChipsToSolverChips(
  chips: number,
  bbChips: number,
  chipsPerBb: number,
  potScale = 1
): number {
  return Math.round((chips / bbChips) * chipsPerBb * safeScale(potScale));
}

export function solverChipsToGameChips(
  solverChips: number,
  bbChips: number,
  chipsPerBb: number,
  potScale = 1
): number {
  return Math.round(((solverChips / chipsPerBb) * bbChips) / safeScale(potScale));
}

/** A zero or NaN scale would silently zero every bet size; fall back to 1. */
function safeScale(potScale: number): number {
  return Number.isFinite(potScale) && potScale > 0 ? potScale : 1;
}
