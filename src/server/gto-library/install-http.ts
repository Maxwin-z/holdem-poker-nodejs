import { setBotStrategyProvider } from "../bot/strategy-registry";
import { HttpLibraryClient } from "./http-client";
import { LibraryStrategyProvider } from "./provider";
// Type-only: the wasm resolver reads its binary with `fs`, which the Worker
// bundle must never see. The Node entry point passes an instance in.
import type { RiverResolver } from "./river-resolver";

/**
 * Point the `gto` bots — and the advice published to a human — at a remote
 * solve library.
 *
 * The Node entry point (`./index`) installs the subprocess-backed client
 * instead; that one cannot be imported here, because pulling `child_process`
 * into a Cloudflare Worker bundle breaks the build. This module is the
 * Worker-safe half and deliberately imports nothing but `fetch`-based code.
 *
 * Safe to call unconditionally and repeatedly: without a URL and secret it
 * leaves the distilled model in place and says so once.
 */
export function installGtoLibraryHttpProvider(config: {
  url?: string;
  secret?: string;
  timeoutMs?: number;
  /** River re-solver (Node only); absent in the Worker, where the river falls back. */
  riverResolver?: RiverResolver | null;
}): boolean {
  if (!config.url || !config.secret) {
    console.log("[gto-library] no url/secret configured; bots stay on the distilled model");
    return false;
  }
  const client = new HttpLibraryClient(config.url, config.secret, config.timeoutMs);
  // Only the `gto` engine: `model` bots must keep playing the distilled net,
  // otherwise a table cannot actually compare the two.
  setBotStrategyProvider(
    new LibraryStrategyProvider(client, undefined, undefined, config.riverResolver || null),
    "gto"
  );
  console.log(
    `[gto-library] GTO bots now query ${config.url}` +
      (config.riverResolver ? ` (river re-solve: ${config.riverResolver.id})` : " (river: fallback)")
  );
  return true;
}
