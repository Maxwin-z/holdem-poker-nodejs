/**
 * River re-solve: the library stops at the turn (LIBRARY_V1 §5.1), so a river
 * decision on a covered line is solved on the spot — a heads-up river subgame
 * built from the library's reach ranges at the end of the turn and the *real*
 * pot and stacks, solved with the vendored MIT solver (ucsandman/postflop,
 * `solver-wasm/`) to 0.5% of the pot.
 *
 * Measured 2026-09-01 (docs/GTO_RESEARCH_2026-09.md §3.3): 40–200 ms per
 * decision on an M1 Max with full-width ranges and the library's river menu.
 *
 * Node only: the wasm glue reads its binary with `fs`, so this module must not
 * be imported from anything the Cloudflare Worker bundles. The provider takes
 * the resolver as an injected dependency for that reason.
 *
 * Conventions (all inherited from the library):
 *  - cards are `rank*4+suit` with suits c/d/h/s = 0..3, combos indexed by
 *    `card_pair_to_index` — identical to the solver's own combo index;
 *  - everything here is in the library's *canonical* suit space: the caller
 *    permutes the turn card, river card and hero's hand with the `perm` the
 *    `weights` op returned, exactly as it does for library queries;
 *  - chip amounts are solver chips (20 per big blind), street totals, so the
 *    labels this returns (`Bet(N)`, `Raise(N)`, `AllIn(N)`) convert through
 *    `toBotChoice` with `potScale = 1`.
 */
import * as path from "path";

export type RiverActionType = "check" | "bet" | "call" | "raise" | "fold" | "allin";

export interface RiverAction {
  player: "OOP" | "IP";
  type: RiverActionType;
  /** Street total after the action, in solver chips (bet/raise/allin). */
  amountTo?: number;
}

export interface RiverResolveInput {
  /** Five canonical-space cards, e.g. "7c6c5cKd2s". */
  board: string;
  /** 1326 reach weights per seat at the end of the turn, canonical space. */
  reach: { oop: number[]; ip: number[] };
  /** Pot as the river is dealt and effective stack behind, in solver chips. */
  pot: number;
  stack: number;
  hero: "OOP" | "IP";
  /** Hero's hand in canonical space, e.g. "AhKh". */
  hand: string;
  /** River actions already taken, in order. */
  riverActions: RiverAction[];
  /**
   * If hero's hand carries no reach weight (a human who got here outside the
   * solved range), add it at this weight so the solver reports a strategy for
   * it — that strategy is hero's best response to the opponent's equilibrium,
   * since a negligible weight cannot move the opponent's play.
   */
  epsilonHand?: number;
  /** Convergence target, percent of the pot. */
  targetPct?: number;
  maxIterations?: number;
}

export interface RiverResolution {
  /** Library-style labels: Check / Fold / Call / Bet(N) / Raise(N) / AllIn(N). */
  actions: string[];
  freqs: number[];
  player: "OOP" | "IP";
  node: number;
  iterations: number;
  exploitabilityPct: number;
  latencyMs: number;
  /** True when hero's hand had to be added at epsilon weight. */
  heroWeightAdded: boolean;
  treeNodes: number;
}

export interface RiverResolver {
  readonly id: string;
  resolve(input: RiverResolveInput): Promise<RiverResolution | null>;
}

const RANKS = "23456789TJQKA";
const SUITS = "cdhs";

/** Library / solver combo index -> the two card ids (lo < hi). */
export function comboCards(index: number): [number, number] {
  const rowStart = (lo: number) => lo * 51 - (lo * lo - lo) / 2;
  let lo = 0;
  while (rowStart(lo + 1) <= index) lo += 1;
  return [lo, index - rowStart(lo) + lo + 1];
}

export function comboIndex(a: number, b: number): number {
  const lo = Math.min(a, b);
  const hi = Math.max(a, b);
  return (lo * (101 - lo)) / 2 + hi - 1;
}

export function cardIdOf(card: string): number {
  const rank = RANKS.indexOf(card[0].toUpperCase());
  const suit = SUITS.indexOf(card[1].toLowerCase());
  if (rank < 0 || suit < 0) throw new Error(`bad card ${card}`);
  return rank * 4 + suit;
}

export function cardStringOf(id: number): string {
  return RANKS[id >> 2] + SUITS[id & 3];
}

/** Explicit-combo range string for the solver from a 1326 weight vector. */
export function rangeString(weights: number[]): string {
  let max = 0;
  for (const w of weights) if (w > max) max = w;
  if (!(max > 0)) return "";
  const tokens: string[] = [];
  for (let i = 0; i < 1326; i += 1) {
    const w = weights[i];
    if (!(w > 0)) continue;
    const [a, b] = comboCards(i);
    tokens.push(`${cardStringOf(b)}${cardStringOf(a)}:${Math.min(1, w / max).toFixed(4)}`);
  }
  return tokens.join(",");
}

/** The library's river menu (config-string: 75%/150%, raise 2.5x ≈ 50% of the post-call pot, all-in). */
const RIVER_BETS = [75, 150];
const RIVER_RAISES = [50];

function buildToml(
  board: string,
  oop: string,
  ip: string,
  pot: number,
  stack: number,
  extraBets: number[],
  extraRaises: number[],
  maxIterations: number,
  targetPct: number
): string {
  const bets = [...new Set([...RIVER_BETS, ...extraBets])].map((x) => x.toFixed(2)).join(", ");
  const raises = [...new Set([...RIVER_RAISES, ...extraRaises])].map((x) => x.toFixed(2)).join(", ");
  const cards = board.match(/.{2}/g)!.join(" ");
  let t = `board = "${cards}"\noop_range = "${oop}"\nip_range = "${ip}"\n`;
  t += `effective_stack = ${stack}\nstarting_pot = ${pot}\nraise_cap = 3\nallin_threshold = 67\n`;
  t += `max_iterations = ${maxIterations}\ntarget_exploitability = ${targetPct}\n`;
  for (const who of ["oop", "ip"]) {
    t += `[sizings.${who}.river]\nbet = { percents = [${bets}], allin = true }\nraise = { percents = [${raises}], allin = true }\n`;
  }
  return t;
}

interface WasmModule {
  solve_spot(
    toml: string,
    maxIterations: number,
    targetPct: number,
    reportEvery: number,
    onProgress: (i: number, chips: number, pct: number) => void
  ): WasmHandle;
  tree_stats(toml: string): string;
}

interface WasmHandle {
  meta(): string;
  node(id: number): string;
  strategy(id: number): Float32Array;
  combos(id: number, player: number): string;
  free(): void;
}

interface TreeNode {
  id: number;
  kind: "decision" | "chance" | "terminal";
  player?: number;
  pot: number;
  stacks: [number, number];
  actions?: Array<{ label: string; text: string; amount_to: number | null; percent_of_pot: number | null; child: number }>;
}

/**
 * Loads the vendored wasm lazily; a broken or missing binary turns into a
 * null resolution (and a counted miss), never a crashed server.
 */
export class WasmRiverResolver implements RiverResolver {
  readonly id = "river-resolve-wasm";
  private module: WasmModule | null = null;
  private loadError: string | null = null;

  constructor(private readonly wasmDir = path.join(__dirname, "solver-wasm")) {}

  private load(): WasmModule | null {
    if (this.module || this.loadError) return this.module;
    try {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      this.module = require(path.join(this.wasmDir, "solver_wasm.js")) as WasmModule;
    } catch (e) {
      this.loadError = e instanceof Error ? e.message : String(e);
      console.warn(`[gto-library] river resolver unavailable: ${this.loadError}`);
    }
    return this.module;
  }

  get status(): string {
    return this.module ? "loaded" : this.loadError ? `failed: ${this.loadError}` : "not loaded";
  }

  async resolve(input: RiverResolveInput): Promise<RiverResolution | null> {
    const wasm = this.load();
    if (!wasm) return null;
    const started = Date.now();

    const heroSeat = input.hero === "OOP" ? 0 : 1;
    const heroCards = input.hand.match(/.{2}/g);
    if (!heroCards || heroCards.length !== 2) throw new Error(`bad hero hand ${input.hand}`);
    const heroIndex = comboIndex(cardIdOf(heroCards[0]), cardIdOf(heroCards[1]));
    const reach = { oop: [...input.reach.oop], ip: [...input.reach.ip] };
    const heroReach = heroSeat === 0 ? reach.oop : reach.ip;
    let heroWeightAdded = false;
    if (!(heroReach[heroIndex] > 0)) {
      if (!(input.epsilonHand && input.epsilonHand > 0)) return null;
      let max = 0;
      for (const w of heroReach) if (w > max) max = w;
      heroReach[heroIndex] = (max || 1) * input.epsilonHand;
      heroWeightAdded = true;
    }

    // Any bet or raise already made on the river goes into the menu at its real
    // size, so the tree contains the actual line instead of a nearest-size stand-in.
    const extraBets: number[] = [];
    const extraRaises: number[] = [];
    let potNow = input.pot;
    let outstanding = 0; // largest street total so far
    for (const a of input.riverActions) {
      if ((a.type === "bet" || a.type === "raise") && a.amountTo !== undefined) {
        if (outstanding === 0) {
          extraBets.push((100 * a.amountTo) / potNow);
        } else {
          const postCallPot = potNow + (outstanding - Math.min(outstanding, 0));
          // The engine defines a raise percent against the pot after calling;
          // the raiser adds (amountTo - outstanding) on top of the call.
          const toCall = outstanding; // the raiser had 0 in before only on a check-raise line; corrected below
          void toCall;
          const added = a.amountTo - outstanding;
          extraRaises.push((100 * added) / (postCallPot + outstanding));
        }
        potNow = input.pot + a.amountTo + outstanding; // approximate running pot for the next size
        outstanding = a.amountTo;
      }
    }

    const toml = buildToml(
      input.board,
      rangeString(reach.oop),
      rangeString(reach.ip),
      input.pot,
      input.stack,
      extraBets.filter((x) => Number.isFinite(x) && x > 0),
      extraRaises.filter((x) => Number.isFinite(x) && x > 0),
      input.maxIterations ?? 400,
      input.targetPct ?? 0.5
    );

    let handle: WasmHandle | null = null;
    try {
      handle = wasm.solve_spot(toml, input.maxIterations ?? 400, input.targetPct ?? 0.5, 25, () => {});
      const meta = JSON.parse(handle.meta()) as {
        iterations: number;
        exploitability_pct_of_pot: number;
        node_count: number;
      };

      // Walk the river actions already taken down to the node hero is at.
      let id = 0;
      let heroInStreet = 0;
      let oppInStreet = 0;
      for (const a of input.riverActions) {
        const n = JSON.parse(handle.node(id)) as TreeNode;
        if (n.kind !== "decision" || !n.actions) return null;
        const candidates = n.actions.filter((x) => x.label === labelFor(a.type));
        if (!candidates.length) return null;
        let best = candidates[0];
        if (a.amountTo !== undefined && candidates.length > 1) {
          let bestDelta = Infinity;
          for (const c of candidates) {
            const delta = c.amount_to === null ? Infinity : Math.abs(c.amount_to - a.amountTo);
            if (delta < bestDelta) {
              bestDelta = delta;
              best = c;
            }
          }
        }
        if ((a.player === "OOP") === (n.player === 0)) {
          if (a.amountTo !== undefined) {
            if (a.player === input.hero) heroInStreet = a.amountTo;
            else oppInStreet = a.amountTo;
          } else if (a.type === "call") {
            if (a.player === input.hero) heroInStreet = oppInStreet;
            else oppInStreet = heroInStreet;
          }
        }
        id = best.child;
      }

      const node = JSON.parse(handle.node(id)) as TreeNode;
      if (node.kind !== "decision" || node.player !== heroSeat || !node.actions) return null;

      const combos = JSON.parse(handle.combos(id, heroSeat)) as Array<{ index: number; cards: string; weight: number }>;
      const slot = combos.findIndex((c) => c.index === heroIndex);
      if (slot < 0) return null;
      const strategy = handle.strategy(id);
      const k = combos.length;
      const freqs = node.actions.map((_, a) => strategy[a * k + slot]);
      const total = freqs.reduce((s, f) => s + f, 0);
      if (!(total > 0)) return null;
      const allinTotal = Math.round(heroInStreet + node.stacks[heroSeat]);
      const actions = node.actions.map((a) => {
        switch (a.label) {
          case "check":
            return "Check";
          case "fold":
            return "Fold";
          case "call":
            return "Call";
          case "allin":
            return `AllIn(${allinTotal})`;
          case "bet":
            return `Bet(${Math.round(a.amount_to || 0)})`;
          default:
            return `Raise(${Math.round(a.amount_to || 0)})`;
        }
      });
      return {
        actions,
        freqs: freqs.map((f) => f / total),
        player: input.hero,
        node: id,
        iterations: meta.iterations,
        exploitabilityPct: meta.exploitability_pct_of_pot,
        latencyMs: Date.now() - started,
        heroWeightAdded,
        treeNodes: meta.node_count,
      };
    } finally {
      if (handle) handle.free();
    }
  }
}

function labelFor(type: RiverActionType): string {
  return type;
}
