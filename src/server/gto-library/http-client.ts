import type {
  LibraryQueryRequest,
  LibraryQueryResponse,
  LibraryStrategy,
  ScenarioMeta,
} from "./client";
import type { LibraryClient, ReachWeights } from "./library-client";

// Captured at load, like the sidecar client does: the simulation harnesses
// compress the game's own timers to run thousands of hands quickly, and if the
// query deadline compresses with them every fetch aborts before it can answer.
// That cost an afternoon of chasing a phantom production bug.
const nativeSetTimeout: typeof setTimeout = setTimeout;
const nativeClearTimeout: typeof clearTimeout = clearTimeout;

/**
 * The solve library over HTTPS.
 *
 * The library is 13 GB of compressed solves on a machine with a disk; the game
 * runs in a Cloudflare Worker where there is no disk, no subprocess, and 128 MB
 * per isolate. So the sidecar stays on that machine and this talks to it.
 *
 * Requests are signed rather than IP-allowlisted: the caller is a Cloudflare
 * edge node and its source address is not stable. The signature covers the
 * timestamp as well as the body, and the server rejects anything more than five
 * minutes off, which bounds replays without either side keeping a nonce table —
 * queries are read-only and idempotent, so a replay inside that window only
 * re-reads what the attacker already had.
 *
 * Uses only `fetch` and Web Crypto, both of which exist in Workers and in
 * Node 18+, so the same file serves the Worker and a local Node server.
 */
export class HttpLibraryClient implements LibraryClient {
  private consecutiveFailures = 0;
  private disabledReason: string | null = null;
  private keyPromise: Promise<CryptoKey> | null = null;
  private nextId = 1;

  readonly latencies: number[] = [];

  constructor(
    private readonly baseUrl: string,
    private readonly secret: string,
    private readonly timeoutMs = 3000,
    /** Consecutive transport failures before the client stops trying. */
    private readonly maxFailures = 5
  ) {
    if (!baseUrl) this.disabledReason = "no library url configured";
    else if (!secret) this.disabledReason = "no library secret configured";
  }

  get disabled(): boolean {
    return this.disabledReason !== null;
  }

  get status(): string {
    return this.disabledReason || `http ${this.baseUrl}`;
  }

  private key(): Promise<CryptoKey> {
    if (!this.keyPromise) {
      this.keyPromise = crypto.subtle.importKey(
        "raw",
        new TextEncoder().encode(this.secret),
        { name: "HMAC", hash: "SHA-256" },
        false,
        ["sign"]
      );
    }
    return this.keyPromise;
  }

  private async sign(ts: number, body: string): Promise<string> {
    const mac = await crypto.subtle.sign(
      "HMAC",
      await this.key(),
      new TextEncoder().encode(`${ts}\n${body}`)
    );
    return Array.from(new Uint8Array(mac))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
  }

  private async send(payload: Record<string, unknown>): Promise<LibraryQueryResponse> {
    if (this.disabled) return { ok: false, error: this.disabledReason! };

    const body = JSON.stringify({ id: this.nextId++, ...payload });
    const ts = Math.floor(Date.now() / 1000);

    const controller = new AbortController();
    const timer = nativeSetTimeout(() => controller.abort(), this.timeoutMs);
    let response: LibraryQueryResponse;
    try {
      const res = await fetch(`${this.baseUrl.replace(/\/$/, "")}/q`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Gto-Ts": String(ts),
          "X-Gto-Sig": await this.sign(ts, body),
        },
        body,
        signal: controller.signal,
      });
      // 401/429 are transport-level and must trip the breaker; a 200 carrying
      // ok:false is a normal hand-level rejection (out of range, terminal node).
      if (!res.ok && res.status !== 200) {
        response = { ok: false, error: `library http ${res.status}` };
      } else {
        response = (await res.json()) as LibraryQueryResponse;
      }
    } catch (e) {
      const aborted = e instanceof Error && e.name === "AbortError";
      response = {
        ok: false,
        error: aborted ? `query timeout after ${this.timeoutMs}ms` : `library fetch failed: ${e}`,
      };
    } finally {
      nativeClearTimeout(timer);
    }

    if (response.ok) {
      this.consecutiveFailures = 0;
      if (typeof response.latency_ms === "number") this.latencies.push(response.latency_ms);
    } else if (isTransportFailure(response.error)) {
      this.consecutiveFailures += 1;
      if (this.consecutiveFailures >= this.maxFailures) {
        this.disabledReason = `${this.maxFailures} consecutive library failures`;
        console.warn(`[gto-library] disabled: ${this.disabledReason}`);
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
    /* nothing to tear down: no process, no socket held open */
  }
}

/**
 * Which errors count towards the circuit breaker. A hand falling outside the
 * solved range is the library working correctly, not a reason to stop asking.
 */
function isTransportFailure(error?: string): boolean {
  if (!error) return false;
  return /timeout|fetch failed|http \d{3}/i.test(error);
}
