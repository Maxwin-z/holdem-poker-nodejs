import * as fs from "fs";
import { setBotStrategyProvider } from "../bot/strategy-registry";
import { getGtoLibraryClient } from "./client";
import { installGtoLibraryHttpProvider } from "./install-http";
import { LibraryStrategyProvider } from "./provider";
import { WasmRiverResolver } from "./river-resolver";

export { WasmRiverResolver } from "./river-resolver";
export type { RiverResolver, RiverResolveInput, RiverResolution } from "./river-resolver";

/**
 * The river re-solver is Node-only (it loads the vendored wasm from disk) and
 * is shared by both library transports. `GTO_RIVER_RESOLVE=0` leaves the
 * river on the fallback engine, which is what production's Worker does today.
 */
function riverResolver(): WasmRiverResolver | null {
  if (process.env.GTO_RIVER_RESOLVE === "0") {
    console.log("[gto-library] river re-solve disabled by GTO_RIVER_RESOLVE=0");
    return null;
  }
  return new WasmRiverResolver();
}

export { GtoLibraryClient, getGtoLibraryClient, resetGtoLibraryClient } from "./client";
export { installGtoLibraryHttpProvider } from "./install-http";
export { LibraryStrategyProvider } from "./provider";
export { matchScenario, buildPostflopHistory } from "./scenario";
export type { ScenarioId, ScenarioDecision, RejectReason } from "./scenario";
export { getLibraryTelemetry, resetLibraryTelemetry } from "./telemetry";

/**
 * Point the bots at the precomputed V1 library.
 *
 * Two ways to reach it, tried in this order:
 *
 *   1. the local volume, when it is mounted — a subprocess on the same disk,
 *      so no network and no shared rate limit;
 *   2. the HTTP service named by `GTO_LIBRARY_URL` + `GTO_LIBRARY_SECRET`,
 *      which is the one production queries.
 *
 * Without the second option a dev box whose external disk is unplugged has no
 * library at all, and the difference is invisible: the advice card just says
 * 简化规则 and every solved-path change looks untestable locally.
 *
 * Safe to call unconditionally: with neither configured the heuristic engine
 * stays in place and the log says which piece was missing.
 */
export function installGtoLibraryProvider(): boolean {
  if (process.env.GTO_LIBRARY_ENABLED === "0") {
    console.log("[gto-library] disabled by GTO_LIBRARY_ENABLED=0");
    return false;
  }
  const libDir = process.env.GTO_LIBRARY_DIR || "/Volumes/mxSSD/gto-library/v1";
  if (fs.existsSync(libDir)) {
    // Only the `gto` engine: `model` bots must keep playing the distilled net,
    // otherwise a table cannot actually compare the two.
    const resolver = riverResolver();
    setBotStrategyProvider(
      new LibraryStrategyProvider(getGtoLibraryClient(), undefined, undefined, resolver),
      "gto"
    );
    console.log(
      `[gto-library] GTO bots now query the V1 library at ${libDir}` +
        (resolver ? ` (river re-solve: ${resolver.id})` : " (river: fallback)")
    );
    return true;
  }
  const url = process.env.GTO_LIBRARY_URL;
  const secret = process.env.GTO_LIBRARY_SECRET;
  if (url && secret) {
    console.log(`[gto-library] volume not mounted at ${libDir}; falling back to HTTP`);
    return installGtoLibraryHttpProvider({
      url,
      secret,
      // The sidecar client already reads this; over the network the same
      // deadline is the one that matters, so honour it on both transports.
      timeoutMs: Number(process.env.GTO_QUERY_TIMEOUT_MS) || undefined,
      riverResolver: riverResolver(),
    });
  }
  console.warn(
    `[gto-library] library not found at ${libDir} and ${
      url ? "GTO_LIBRARY_SECRET is unset" : "no GTO_LIBRARY_URL/GTO_LIBRARY_SECRET"
    }; bots stay on the heuristic engine`
  );
  return false;
}
