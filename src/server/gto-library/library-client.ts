import type {
  LibraryQueryRequest,
  LibraryQueryResponse,
  LibraryStrategy,
  ScenarioMeta,
} from "./client";

/**
 * What the strategy provider needs from the library, independent of how the
 * library is reached.
 *
 * There are two implementations and the split is not cosmetic:
 *
 *  - `GtoLibraryClient` spawns the Python sidecar and talks to it over pipes.
 *    It imports `child_process`, so it can only run on a real Node server.
 *  - `HttpLibraryClient` calls a remote instance of that same sidecar over
 *    HTTPS. It uses nothing but `fetch` and Web Crypto, so it also runs inside
 *    a Cloudflare Worker / Durable Object — where there are no subprocesses,
 *    no filesystem, and 128 MB of memory against a 23.7 MB tree.
 *
 * Everything above this interface (scenario gating, suit-permutation
 * expectations, telemetry) is identical either way.
 */
export interface ReachWeights {
  oop: number[];
  ip: number[];
  node: number;
  canonFlop: string;
  /** Suit permutation applied to the flop: `perm[original] = canonical`. */
  perm: number[];
}

export interface LibraryClient {
  readonly disabled: boolean;
  readonly status: string;
  readonly latencies: number[];

  query(request: LibraryQueryRequest): Promise<LibraryQueryResponse>;
  meta(scenario: string): Promise<ScenarioMeta | null>;
  combos(flop: string, scenario: string): Promise<{ oop: string[]; ip: string[] } | null>;
  /**
   * Per-combo reach weights for both players at the node the history leads
   * to, in canonical suit space. `perm[originalSuit] = canonicalSuit` is the
   * permutation the sidecar applied to the flop; anything combined with these
   * weights (a turn or river card, hero's hand) must go through the same one.
   */
  weights(
    flop: string,
    scenario: string,
    history: Array<{ action: string } | { card: string }>
  ): Promise<ReachWeights | null>;
  /**
   * The acting range's strategy at the node, for the advice card's range table.
   * Optional on purpose: a library build without the `strategy` op answers
   * `ok:false`, which has to degrade to "no grid", never to "no advice".
   */
  strategy?(
    flop: string,
    scenario: string,
    history: Array<{ action: string } | { card: string }>
  ): Promise<LibraryStrategy | null>;
  shutdown(): void;
}
