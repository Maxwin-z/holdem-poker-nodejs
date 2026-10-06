import { GATE_CLOSED_CODE, GATE_ENTRY_PATH } from "../shared/gate";

let leaving = false;

export function isGateClosed(rsp: any): boolean {
  return !!rsp && rsp.code === GATE_CLOSED_CODE;
}

/**
 * Drops the pass and reloads. The server then answers this same URL with the
 * landing page, so an invite link keeps its room for the next visit.
 */
export function leaveGate() {
  if (leaving) {
    return;
  }
  leaving = true;
  fetch(GATE_ENTRY_PATH, { method: "DELETE" })
    .catch(() => undefined)
    .then(() => window.location.reload());
}

/**
 * A pass in its grace period still loads the app so that a seated player can
 * come back after a reload. Anyone else has nothing left to do here.
 */
export async function checkGateOnBoot() {
  try {
    const status = await (await fetch(GATE_ENTRY_PATH)).json();
    if (status?.data?.state !== "grace") {
      return;
    }
    const token = localStorage["token"];
    if (token) {
      const room = await (
        await fetch("/currentroom", { headers: { authorization: token } })
      ).json();
      if (room?.code === 0 && room.data) {
        return;
      }
    }
    leaveGate();
  } catch (error) {
    // A backend without the gate (local Node server) answers with something
    // else entirely; there is nothing to enforce then.
  }
}
