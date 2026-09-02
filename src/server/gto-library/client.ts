import { ChildProcessWithoutNullStreams, spawn } from "child_process";
import * as fs from "fs";
import * as path from "path";
import * as readline from "readline";
import type { ReachWeights } from "./library-client";

export interface LibraryQueryRequest {
  flop: string;
  scenario: string;
  hand: string;
  history: Array<{ action: string } | { card: string }>;
}

export interface LibraryQueryResponse {
  ok: boolean;
  error?: string;
  actions?: string[];
  freqs?: number[];
  player?: "OOP" | "IP";
  exact_face?: boolean;
  face?: string;
  canon_flop?: string;
  perm?: number[];
  query_hand?: string;
  translated?: Array<[string, string]>;
  terminal?: boolean;
  node?: number;
  latency_ms?: number;
}

/**
 * The whole reaching range's strategy at one node, aggregated to the 169 hand
 * classes. Class granularity is what makes this cheap *and* correct to ship
 * without an inverse suit permutation: permuting suits never moves a hand out
 * of its class.
 */
export interface LibraryStrategy {
  /** Which seat's strategy this is — the one to act at the node. */
  player: "OOP" | "IP";
  /** Solver action labels, e.g. ["Check", "Bet(132)"]. Indexes match `freqs`. */
  actions: string[];
  cells: LibraryStrategyCell[];
}

export interface LibraryStrategyCell {
  /** Hand class, e.g. "AKs" / "JJ" / "T9o". */
  hand: string;
  /** How many combos of this class still reach the node. */
  combos: number;
  /** Reach weight of the class, before normalising the frequencies. */
  weight: number;
  /** Reach-weighted action frequencies, summing to 1, aligned with `actions`. */
  freqs: number[];
}

export interface ScenarioMeta {
  chips_per_bb: number;
  starting_pot_bb: number;
  effective_stack_bb: number;
  preflop_line: string;
  faces: number;
}

// Captured at load so the simulation harness can compress the game's own
// timers without also compressing the sidecar's query deadline.
const nativeSetTimeout: typeof setTimeout = setTimeout;
const nativeClearTimeout: typeof clearTimeout = clearTimeout;

const DEFAULT_LIB = process.env.GTO_LIBRARY_DIR || "/Volumes/mxSSD/gto-library/v1";
const DEFAULT_PIPELINE =
  process.env.GTO_PIPELINE_SCRIPTS ||
  "/Users/maxwin/workspace/gto-trainer/pipeline/scripts";
const QUERY_TIMEOUT_MS = Number(process.env.GTO_QUERY_TIMEOUT_MS || 3000);
/** After this many consecutive failures the client stops trying and the bots
 *  stay on the heuristic engine — a broken sidecar must not stall the table. */
const MAX_CONSECUTIVE_FAILURES = 5;

interface Pending {
  resolve: (value: LibraryQueryResponse) => void;
  timer: NodeJS.Timeout;
}

/**
 * Talks to the Python sidecar over newline-delimited JSON.
 *
 * The sidecar owns flop canonicalisation and the suit permutation, so callers
 * pass real cards and never think about the 1755 isomorphism classes.
 */
export class GtoLibraryClient {
  private proc: ChildProcessWithoutNullStreams | null = null;
  private pending = new Map<number, Pending>();
  private nextId = 1;
  private readyPromise: Promise<boolean> | null = null;
  private consecutiveFailures = 0;
  private disabledReason: string | null = null;

  readonly latencies: number[] = [];

  constructor(
    private readonly libDir: string = DEFAULT_LIB,
    private readonly pipelineScripts: string = DEFAULT_PIPELINE
  ) {}

  get disabled(): boolean {
    return this.disabledReason !== null;
  }

  get status(): string {
    return this.disabledReason || (this.proc ? "running" : "not-started");
  }

  private start(): Promise<boolean> {
    if (this.readyPromise) return this.readyPromise;
    this.readyPromise = new Promise<boolean>((resolve) => {
      const script = resolveSidecarScript();
      let proc: ChildProcessWithoutNullStreams;
      try {
        proc = spawn(
          process.env.GTO_PYTHON || "python3",
          [script, "--lib", this.libDir, "--pipeline-scripts", this.pipelineScripts],
          { stdio: ["pipe", "pipe", "pipe"] }
        );
      } catch (error) {
        this.disable(`sidecar spawn failed: ${String(error)}`);
        resolve(false);
        return;
      }
      this.proc = proc;

      let settled = false;
      const rl = readline.createInterface({ input: proc.stdout });
      rl.on("line", (line) => {
        let msg: LibraryQueryResponse & { id?: number; ready?: boolean; fatal?: string };
        try {
          msg = JSON.parse(line);
        } catch {
          return;
        }
        if (!settled) {
          settled = true;
          if (msg.ready) {
            resolve(true);
          } else {
            this.disable(msg.fatal || "sidecar did not report ready");
            resolve(false);
          }
          return;
        }
        if (typeof msg.id === "number") this.settle(msg.id, msg);
      });

      proc.stderr.on("data", (chunk) => {
        const text = String(chunk).trim();
        if (text) console.warn("[gto-library sidecar]", text);
      });

      proc.on("exit", (code) => {
        this.proc = null;
        this.readyPromise = null;
        this.pending.forEach((p, id) =>
          this.settle(id, { ok: false, error: `sidecar exited (${code})` })
        );
        if (!settled) {
          settled = true;
          this.disable(`sidecar exited during startup (${code})`);
          resolve(false);
        }
      });

      proc.on("error", (error) => {
        if (!settled) {
          settled = true;
          this.disable(`sidecar error: ${error.message}`);
          resolve(false);
        }
      });
    });
    return this.readyPromise;
  }

  private settle(id: number, msg: LibraryQueryResponse) {
    const p = this.pending.get(id);
    if (!p) return;
    nativeClearTimeout(p.timer);
    this.pending.delete(id);
    p.resolve(msg);
  }

  private disable(reason: string) {
    this.disabledReason = reason;
    console.warn(`[gto-library] disabled: ${reason}`);
  }

  private async send(payload: Record<string, unknown>): Promise<LibraryQueryResponse> {
    if (this.disabled) return { ok: false, error: this.disabledReason! };
    const ready = await this.start();
    if (!ready || !this.proc) return { ok: false, error: this.disabledReason || "not ready" };

    const id = this.nextId++;
    const response = await new Promise<LibraryQueryResponse>((resolve) => {
      const timer = nativeSetTimeout(() => {
        this.pending.delete(id);
        resolve({ ok: false, error: `query timeout after ${QUERY_TIMEOUT_MS}ms` });
      }, QUERY_TIMEOUT_MS);
      this.pending.set(id, { resolve, timer });
      this.proc!.stdin.write(`${JSON.stringify({ id, ...payload })}\n`);
    });

    if (response.ok) {
      this.consecutiveFailures = 0;
      if (typeof response.latency_ms === "number") {
        this.latencies.push(response.latency_ms);
      }
    } else if (isInfrastructureFailure(response.error)) {
      // Hand-level rejections (out of range, unmapped action) are normal and
      // must not count towards the circuit breaker.
      this.consecutiveFailures += 1;
      if (this.consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
        this.disable(`${MAX_CONSECUTIVE_FAILURES} consecutive sidecar failures`);
      }
    }
    return response;
  }

  query(request: LibraryQueryRequest): Promise<LibraryQueryResponse> {
    return this.send({ op: "query", ...request });
  }

  async meta(scenario: string): Promise<ScenarioMeta | null> {
    const response = (await this.send({ op: "meta", scenario })) as LibraryQueryResponse & {
      meta?: ScenarioMeta;
    };
    return response.ok && response.meta ? response.meta : null;
  }

  /**
   * Which hands reach this scenario, in the real suits of the flop given.
   * Dealing from these instead of from the full deck is what stops most spots
   * falling outside the solved ranges (LIBRARY_V1 §4.2).
   */
  async combos(
    flop: string,
    scenario: string
  ): Promise<{ oop: string[]; ip: string[] } | null> {
    const response = (await this.send({ op: "combos", flop, scenario })) as
      LibraryQueryResponse & { oop?: string[]; ip?: string[] };
    return response.ok && response.oop && response.ip
      ? { oop: response.oop, ip: response.ip }
      : null;
  }

  /**
   * Per-combo reach weights for both players at the node the history leads to,
   * in canonical space. A re-solve must start from these, not from the preflop
   * ranges: by the turn, the flop actions have already filtered both sides.
   */
  async weights(
    flop: string,
    scenario: string,
    history: Array<{ action: string } | { card: string }>
  ): Promise<ReachWeights | null> {
    const response = (await this.send({ op: "weights", flop, scenario, history })) as
      LibraryQueryResponse & { oop?: number[]; ip?: number[]; canon_flop?: string };
    return response.ok && response.oop && response.ip
      ? {
          oop: response.oop,
          ip: response.ip,
          node: response.node ?? 0,
          canonFlop: response.canon_flop || flop,
          perm: response.perm || [0, 1, 2, 3],
        }
      : null;
  }

  async strategy(
    flop: string,
    scenario: string,
    history: Array<{ action: string } | { card: string }>
  ): Promise<LibraryStrategy | null> {
    const response = (await this.send({ op: "strategy", flop, scenario, history })) as
      LibraryQueryResponse & Partial<LibraryStrategy>;
    // An older library build does not know this op and answers ok:false. That
    // is a missing grid, not a broken decision, so it must stay a null.
    return response.ok && response.actions && response.cells
      ? {
          player: response.player === "IP" ? "IP" : "OOP",
          actions: response.actions,
          cells: response.cells,
        }
      : null;
  }

  shutdown() {
    this.pending.forEach((p) => nativeClearTimeout(p.timer));
    this.pending.clear();
    if (this.proc) {
      this.proc.stdin.end();
      this.proc.kill();
      this.proc = null;
    }
    this.readyPromise = null;
  }
}

/**
 * tsc does not copy .py files into dist/, so a compiled server has to reach
 * back into the source tree for the sidecar.
 */
function resolveSidecarScript(): string {
  const candidates = [
    path.join(__dirname, "sidecar.py"),
    path.join(process.cwd(), "src/server/gto-library/sidecar.py"),
    path.join(__dirname, "../../../../src/server/gto-library/sidecar.py"),
  ];
  const found = candidates.find((candidate) => fs.existsSync(candidate));
  return found || candidates[0];
}

function isInfrastructureFailure(error?: string): boolean {
  if (!error) return false;
  return /timeout|exited|spawn|not ready|JSON/i.test(error);
}

let shared: GtoLibraryClient | null = null;

export function getGtoLibraryClient(): GtoLibraryClient {
  if (!shared) shared = new GtoLibraryClient();
  return shared;
}

export function resetGtoLibraryClient() {
  if (shared) shared.shutdown();
  shared = null;
}
