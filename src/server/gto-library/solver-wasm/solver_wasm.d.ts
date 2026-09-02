/* tslint:disable */
/* eslint-disable */

/**
 * A loaded or freshly solved spot: the strategies, plus everything needed to answer
 * questions about them without re-solving.
 */
export class SolutionHandle {
    private constructor();
    free(): void;
    [Symbol.dispose](): void;
    /**
     * Live combos `player` can hold at `id` — the combo axis of every array below.
     */
    combo_count(id: number, player: number): number;
    /**
     * The weight each entry of [`SolutionHandle::combo_evs`] carries when aggregating,
     * as a `Float32Array` in the same slot order.
     *
     * `sum(weight * ev) / sum(weight)` over the non-`NaN` slots is `player`'s EV in
     * chips for their whole range at this node, on the zero-sum convention. At the root
     * that reproduces `root_evs().zero_sum[player]` exactly.
     *
     * It is `reach * compatible_mass`: how much of this player's range holds the combo,
     * times how much of the opponent's range can be there facing it.
     */
    combo_ev_weights(id: number, player: number): Float32Array;
    /**
     * Per-combo EV in chips for `player` at node `id`, as a `Float32Array` in the same
     * slot order as [`SolutionHandle::combos`].
     *
     * # What the number means
     *
     * "What this hand is worth here, in chips, if the hand is played out from this node
     * with both players following the solved average strategy." It is a **zero-sum** EV:
     * net chips against the start of the solve, so the two players' range-level figures
     * sum to 0 (less rake), not to the pot. Add `starting_pot / 2` for the pot-share
     * convention — see [`SolutionHandle::root_evs`], which reports both.
     *
     * # How it is computed
     *
     * The opponent's reach vector at `id` is walked down from the root (range weights,
     * times the opponent's average-strategy probabilities on the path, compacted and
     * weighted across each chance edge) and handed to `br::subtree_values` with
     * `maximize = false`. Each combo's raw counterfactual value is then divided by that
     * combo's **compatible opponent mass** at this node — without it a hand that blocks
     * most of the opponent's range would look small purely because less mass reaches it.
     *
     * That is the whole denominator. The engine's deal weights are conditional
     * (`1 / (unseen - 4)`, since four of the unseen cards are in the two players' hands),
     * so every pair carries exactly one unit of runout mass at every chance depth and
     * there is no residual runout factor left to divide out.
     *
     * # Zero mass
     *
     * A combo whose compatible opponent mass at this node is 0 — the opponent's range
     * cannot reach here holding anything this hand does not block — has **no defined
     * EV**, and its slot is `NaN`. Test with `Number.isNaN` and render it as blank, not
     * as 0.0: a chip value of zero means break-even, which is a different claim. (The
     * engine's own `root_combo_evs` returns 0.0 in the same situation; this deliberately
     * does not.)
     */
    combo_evs(id: number, player: number): Float32Array;
    /**
     * `player`'s live combos at `id`, in slot order, as a JSON array of
     * `{index, cards, weight}`.
     *
     * `index` is the canonical 1326-combo index (matching [`parse_range`] and
     * [`combo_labels`]), `cards` is e.g. `"AhKh"`, and `weight` is that combo's reach at
     * this node: its range weight times this player's own average-strategy probability
     * for every action taken on the path here. Deal probabilities are excluded, so the
     * weights stay on the range's own scale — use them for a range grid, and
     * [`SolutionHandle::combo_ev_weights`] to average EVs.
     */
    combos(id: number, player: number): string;
    /**
     * Solve metadata and the headline numbers, as a JSON string:
     * `format_version`, `engine_version`, `iterations`, `wall_seconds`,
     * `exploitability_chips`, `exploitability_pct_of_pot`, `root_evs`
     * (both conventions), `node_count`, `board`, `street`, `starting_pot`,
     * `effective_stack`, `oop_range`, `ip_range`, `root_combos` (counts per player),
     * and `locks`.
     *
     * `locks` is one `{node, player, line}` per frozen decision node, in config order —
     * empty for an ordinary solve. Those nodes' strategies are the locked distributions
     * rather than solved ones, which is what a UI badge should say, and
     * `exploitability_*` is measured against the locked profile.
     */
    meta(): string;
    /**
     * Everything public about one node, as a JSON string.
     *
     * Always: `id`, `kind` (`"decision"`/`"chance"`/`"terminal"`), `street`, `board`
     * (card strings known at this node), `pot`, `stacks` `[oop, ip]`.
     *
     * Decision nodes add `player`, `locked` (true when this node's strategy was frozen
     * by a config lock rather than solved), and `actions`, each
     * `{label, text, amount_to, percent_of_pot, child}` — `label` is one of
     * `fold`/`check`/`call`/`bet`/`raise`/`allin`; `amount_to` is the street total the
     * player has in after the action (bet/raise only, else `null`); `percent_of_pot` is
     * the sizing as the config expresses it — against the pot at this node for a bet,
     * against the post-call pot for a raise (`null` otherwise).
     *
     * Chance nodes add `valid_cards`, one `{card, child}` per card that can still be
     * dealt (every card not already on `board`).
     *
     * Terminal nodes add `terminal`: `{"kind":"fold","folder":p,"pot":x}` where `pot` is
     * the matched pot with the uncalled bet already returned, or
     * `{"kind":"showdown","pot":x}`.
     */
    node(id: number): string;
    /**
     * Actions at a decision node; 0 at a chance or terminal node.
     */
    num_actions(id: number): number;
    /**
     * Root EVs in both display conventions, as a JSON string
     * `{"zero_sum":[oop,ip],"pot_share":[oop,ip]}`.
     *
     * `zero_sum` is net chips against the start of the solve and sums to 0 (less rake).
     * `pot_share` is the PioSOLVER-style pot-inclusive figure and sums to the starting
     * pot. Both are per hand, averaged over each player's whole range.
     */
    root_evs(): string;
    /**
     * The average strategy at decision node `id` as a `Float32Array`, **action-major**:
     * `strategy[a * combo_count(id, player) + i]` is the probability the acting player
     * takes action `a` with combo slot `i`. Each combo's entries sum to 1.
     *
     * A combo that never reached this node is reported uniform over the actions, which
     * is the engine's convention, not a solved frequency.
     */
    strategy(id: number): Float32Array;
    /**
     * Re-serializes this solution to JSON, for download or for a later
     * [`load_solution`]. Round-trips exactly: a handle from [`solve_spot`] and the
     * handle from `load_solution(handle.to_json())` hold identical data.
     */
    to_json(): string;
    /**
     * Number of nodes in the tree. Valid ids are `0 .. node_count()`.
     */
    readonly node_count: number;
}

/**
 * The 1326 canonical combo labels (`"AhKh"`) in combo-index order, as a JSON array.
 *
 * Call once and cache: it is the axis every weight array from [`parse_range`] is
 * indexed by.
 */
export function combo_labels(): string;

/**
 * Parses and validates a saved solution document.
 *
 * `json` is the text of a file written by `Solution::save` / [`SolutionHandle::to_json`].
 * The engine's structure guard runs first (node count, per-node acting player, action
 * count and array length against a tree rebuilt from the embedded config); this then
 * additionally checks that **every** decision node in the rebuilt tree carries a
 * strategy of the right combo width, because a gap there would panic later inside the
 * best-response walk, and a wasm panic cannot be caught.
 */
export function load_solution(json: string): SolutionHandle;

/**
 * Expands a range string into per-combo weights, for a range-editor preview grid.
 *
 * `"random"` (any case) is the full 1326-combo range; anything else is standard range
 * notation. Returns a JSON string
 * `{"num_combos":1326,"nonzero":N,"total_weight":W,"weights":[...1326 floats...]}`,
 * indexed by canonical combo index — the same index [`combo_labels`] labels and the
 * same one [`SolutionHandle::combos`] reports per slot.
 */
export function parse_range(range: string): string;

/**
 * Solves a spot in the browser and returns a handle on the result.
 *
 * `config_toml` is the same TOML the CLI reads. `max_iterations` and `target_pct`
 * override the config's own `max_iterations` / `target_exploitability`: the run stops at
 * whichever comes first, `target_pct` being exploitability as a **percent of the pot**.
 *
 * `report_every` is both the progress interval and the granularity of the stop check, so
 * it must be at least 1. Each report costs two full best-response walks — keep it coarse.
 *
 * `on_progress(iteration, exploitability_chips, exploitability_pct_of_pot)` is called on
 * the calling thread; an exception it throws is swallowed so a UI bug cannot abandon a
 * half-finished solve. There is no yielding: this blocks until the run ends, so drive it
 * from a Web Worker if the page must stay responsive.
 *
 * Call [`tree_stats`] first. This allocates `solver_storage_bytes` up front, and a
 * failed allocation in wasm aborts the module rather than returning an error.
 *
 * # Node locking
 *
 * `[[locks]]` entries in the TOML freeze the acting player's strategy at the nodes
 * their lines name, and the rest of the tree is solved around them — see
 * [`engine::config::NodeLock`] for the syntax. There is no separate argument: the locks
 * are part of the spot, they travel in the config the returned handle embeds, and
 * `to_json()` -> [`load_solution`] reproduces the same constrained game. A locked node's
 * `strategy(id)` is the frozen distribution exactly, and `meta().locks` says which nodes
 * they are. Exploitability then means exploitability *given* the locks; see the
 * `engine::br` module docs.
 */
export function solve_spot(config_toml: string, max_iterations: number, target_pct: number, report_every: number, on_progress: Function): SolutionHandle;

export function start(): void;

/**
 * Preflight for [`solve_spot`]: what this config would cost, without solving it.
 *
 * Builds the tree and per-board combo tables — the same setup a solve does — but never
 * allocates the solver's regret/strategy arrays. Returns a JSON string:
 *
 * ```json
 * {
 *   "nodes": { "decision": 3, "chance": 0, "fold": 2, "showdown": 2, "total": 12 },
 *   "boards": 1,
 *   "root_combos": [11, 12],
 *   "strategy_entries": 46,
 *   "solver_storage_bytes": 368,
 *   "solution_strategy_bytes": 184,
 *   "chance_map_bytes": 0,
 *   "total_bytes": 368
 * }
 * ```
 *
 * `locks` is the number of `[[locks]]` entries in the config that resolved, and is the
 * cheapest way to find out whether a config's locks are well formed: this call builds
 * the tree, so a bad line or a mis-shaped distribution is reported here rather than
 * after a solve has been paid for.
 *
 * `strategy_entries` is the number of (action, combo) pairs over all decision nodes.
 * `solver_storage_bytes` is `entries * 2 * 4` — the regret and cumulative-strategy
 * arrays a solve needs resident. `solution_strategy_bytes` is `entries * 4`, the size
 * of the strategy payload in the exported JSON's numeric form (the text encoding is
 * several times larger). `total_bytes` is `solver_storage_bytes + chance_map_bytes`,
 * the figure to compare against a browser's budget.
 */
export function tree_stats(config_toml: string): string;
