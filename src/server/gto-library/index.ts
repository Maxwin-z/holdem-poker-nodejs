import * as fs from "fs";
import { setBotStrategyProvider } from "../bot/strategy-registry";
import { getGtoLibraryClient } from "./client";
import { LibraryStrategyProvider } from "./provider";

export { GtoLibraryClient, getGtoLibraryClient, resetGtoLibraryClient } from "./client";
export { LibraryStrategyProvider } from "./provider";
export { matchScenario, buildPostflopHistory } from "./scenario";
export type { ScenarioId, ScenarioDecision, RejectReason } from "./scenario";
export { getLibraryTelemetry, resetLibraryTelemetry } from "./telemetry";

/**
 * Point the bots at the precomputed V1 library. Safe to call unconditionally:
 * if the library volume is not mounted the heuristic engine stays in place.
 */
export function installGtoLibraryProvider(): boolean {
  if (process.env.GTO_LIBRARY_ENABLED === "0") {
    console.log("[gto-library] disabled by GTO_LIBRARY_ENABLED=0");
    return false;
  }
  const libDir = process.env.GTO_LIBRARY_DIR || "/Volumes/mxSSD/gto-library/v1";
  if (!fs.existsSync(libDir)) {
    console.warn(
      `[gto-library] library not found at ${libDir}; bots stay on the heuristic engine`
    );
    return false;
  }
  // Only the `gto` engine: `model` bots must keep playing the distilled net,
  // otherwise a table cannot actually compare the two.
  setBotStrategyProvider(new LibraryStrategyProvider(getGtoLibraryClient()), "gto");
  console.log(`[gto-library] GTO bots now query the V1 library at ${libDir}`);
  return true;
}
