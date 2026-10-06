/**
 * Contract between the entry gate (Cloudflare worker) and the client.
 *
 * The names are deliberately bland: these paths and cookies are visible to
 * anyone who opens the landing page, pass or no pass.
 */

/** `code` of an API response refused because the visitor's pass is not valid. */
export const GATE_CLOSED_CODE = -2;

/** POST = present a line, GET = pass status, DELETE = drop the pass. */
export const GATE_ENTRY_PATH = "/api/verse";
/** Admin only: GET = current code, POST = cut a new one. */
export const GATE_ADMIN_PATH = "/api/seal";
/** Admin page. Serves the landing page to anyone without the admin cookie. */
export const GATE_ADMIN_PAGE = "/inkstone";

export const GATE_PASS_COOKIE = "ink";
export const GATE_ADMIN_COOKIE = "seal";

/**
 * - `valid`: may create and join rooms.
 * - `grace`: the code ran out; the app still loads so a player who is seated
 *   can refresh or reconnect, but no new room may be entered.
 * - `none`: sees only the landing page.
 * - `open`: this backend does not enforce the gate (local Node server).
 */
export type GateState = "valid" | "grace" | "none" | "open";
