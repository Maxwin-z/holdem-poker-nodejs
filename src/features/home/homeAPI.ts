import { ApiRsp } from "../../ApiType";
import { isGateClosed, leaveGate } from "../../app/gate";

/** An expired pass sends the visitor back to the landing page. */
function gated(rsp: any): ApiRsp {
  if (isGateClosed(rsp)) {
    leaveGate();
    return { code: -1, error: rsp.error };
  }
  return rsp;
}

export function loadToken() {
  return localStorage["token"];
}

export async function roominfo(): Promise<ApiRsp> {
  const rsp = await fetch("/currentroom", {
    method: "GET",
    headers: {
      authorization: localStorage["token"],
    },
  });
  return await rsp.json();
}

export async function createroom(
  sb: number,
  buyin: number
): Promise<ApiRsp> {
  const rsp = await fetch("/createroom", {
    method: "POST",
    body: JSON.stringify({
      sb,
      buyin,
    }),
    headers: {
      authorization: localStorage["token"],
      "Content-Type": "application/json",
    },
  });
  return gated(await rsp.json());
}

export async function joinroom(roomid: string): Promise<ApiRsp> {
  const rsp = await fetch("/joinroom", {
    method: "POST",
    body: JSON.stringify({
      roomid,
    }),
    headers: {
      authorization: localStorage["token"],
      "Content-Type": "application/json",
    },
  });
  return gated(await rsp.json());
}
