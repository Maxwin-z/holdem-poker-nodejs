import * as jwt from "jsonwebtoken";
import { createHmac } from "node:crypto";
import {
  attachPokerWebSocket,
  detachPokerWebSocket,
  handlePokerWebSocketMessage,
  PokerWebSocket,
} from "../src/server/api/ws";
import {
  createRoom,
  userEnterRoom,
  userMap,
} from "../src/server/service";
import User from "../src/server/service/User";
import {
  PlayerAnalyticsStore,
  setPlayerAnalyticsStore,
} from "../src/server/analytics/player-analytics";
import type { AnalyticsSqliteDatabase } from "../src/server/analytics/player-analytics";
import type { AnalyticsWindow } from "../src/shared/playerAnalytics";
import {
  AiReplayStore,
  setAiReplayStore,
} from "../src/server/replay/ai-replay-store";
import {
  GameStateStore,
  restoreGameState,
  setGameStateStore,
} from "../src/server/persistence";
import { installGtoLibraryHttpProvider } from "../src/server/gto-library/install-http";
import { ActionType } from "../src/ApiType";
import {
  GATE_ADMIN_TTL_MS,
  GATE_GRACE_MS,
  GateAttemptLimiter,
  GateCodeStore,
  gateCookie,
  gateSecretEquals,
  gateState,
  isGateAdmin,
  parseCookies,
  signGateToken,
  verifyGateToken,
} from "../src/server/gate";
import {
  GATE_ADMIN_COOKIE,
  GATE_ADMIN_PAGE,
  GATE_ADMIN_PATH,
  GATE_CLOSED_CODE,
  GATE_ENTRY_PATH,
  GATE_PASS_COOKIE,
} from "../src/shared/gate";
// Wrangler bundles .html imports as text. Keeping the two gate pages out of
// ./build means a visitor without a pass cannot fetch anything but these.
import heroHtml from "./gate/hero.html";
import studioHtml from "./gate/studio.html";

interface Env {
  ASSETS: Fetcher;
  POKER_SERVER: DurableObjectNamespace;
  JWT_SECRET: string;
  /** 管理员的超级口令；未配置时没有人能进入口令生成页。 */
  GATE_ADMIN_CODE?: string;
  /** 远端策略库；未配置则机器人留在蒸馏模型上。 */
  GTO_LIBRARY_URL?: string;
  GTO_LIBRARY_SECRET?: string;
}

interface SocketMessageEvent {
  data: string | ArrayBuffer;
}

type CloudflarePokerWebSocket = WebSocket & PokerWebSocket;

const API_PATHS = new Set([
  "/root",
  "/json",
  "/register",
  "/currentroom",
  "/createroom",
  "/joinroom",
  "/api/me/stats",
  "/api/me/ai-replays",
]);

type DurableSqlCursor = {
  toArray(): Record<string, unknown>[];
};

type DurableSqlStorage = {
  exec(query: string, ...bindings: any[]): DurableSqlCursor;
};

function analyticsDatabase(sql: DurableSqlStorage): AnalyticsSqliteDatabase {
  return {
    exec(query: string) {
      sql.exec(query).toArray();
    },
    prepare(query: string) {
      return {
        run(...params: any[]) {
          sql.exec(query, ...params).toArray();
        },
        get(...params: any[]) {
          return sql.exec(query, ...params).toArray()[0];
        },
        all(...params: any[]) {
          return sql.exec(query, ...params).toArray();
        },
      };
    },
  };
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

function success(data: unknown): Response {
  return json({ code: 0, data });
}

const GATE_CLOSED_MESSAGE = "此行已尽，请回山门";

function gateClosed(): Response {
  return json({ code: GATE_CLOSED_CODE, error: GATE_CLOSED_MESSAGE });
}

function gatePage(html: string): Response {
  return new Response(html, {
    headers: {
      "content-type": "text/html; charset=utf-8",
      // The same URL serves the app once the visitor holds a pass.
      "cache-control": "no-store",
      vary: "cookie",
    },
  });
}

function gateTokens(request: Request, secret: string) {
  const cookies = parseCookies(request.headers.get("cookie"));
  return {
    pass: verifyGateToken(cookies[GATE_PASS_COOKIE], secret),
    admin: verifyGateToken(cookies[GATE_ADMIN_COOKIE], secret),
  };
}

function isSecure(request: Request): boolean {
  return new URL(request.url).protocol === "https:";
}

function errorResponse(error: unknown): Response {
  const message =
    typeof error === "string"
      ? error
      : error instanceof Error
        ? error.message
        : String(error);
  return json({ code: -1, error: message });
}

async function readJson(request: Request): Promise<Record<string, any>> {
  const contentType = request.headers.get("content-type") || "";
  if (!contentType.includes("application/json")) {
    throw new Error("Content-Type must be application/json");
  }
  return request.json();
}

function authenticatedUser(request: Request, secret: string) {
  const token = request.headers.get("authorization") || "";
  return {
    token,
    name: nameFromToken(token, secret),
  };
}

function nameFromToken(token: string, secret: string): string {
  const payload = jwt.verify(token, secret);
  if (typeof payload === "string") {
    return payload.split("@")[0];
  }
  if (typeof payload.name === "string" && payload.name.length > 0) {
    return payload.name;
  }
  throw new Error("invalid token");
}

function ensureUser(token: string, name: string): User {
  if (!userMap[token]) {
    userMap[token] = new User(token, name, "");
  }
  return userMap[token];
}

export class PokerServer {
  private readonly analytics: PlayerAnalyticsStore;
  private readonly replays: AiReplayStore;
  private readonly gateCodes: GateCodeStore;
  private readonly gateAttempts = new GateAttemptLimiter();

  constructor(
    private readonly state: DurableObjectState,
    private readonly env: Env
  ) {
    this.analytics = new PlayerAnalyticsStore(
      analyticsDatabase(state.storage.sql as unknown as DurableSqlStorage)
    );
    setPlayerAnalyticsStore(this.analytics);
    this.replays = new AiReplayStore(
      analyticsDatabase(state.storage.sql as unknown as DurableSqlStorage)
    );
    setAiReplayStore(this.replays);
    this.gateCodes = new GateCodeStore(
      analyticsDatabase(state.storage.sql as unknown as DurableSqlStorage)
    );
    // Durable Object storage outlives both eviction and redeploys, so the
    // rooms come back instead of every player being bounced to the lobby.
    setGameStateStore(
      new GameStateStore(
        analyticsDatabase(state.storage.sql as unknown as DurableSqlStorage)
      )
    );
    restoreGameState();
    // Until this call, the deployed game had no library at all: the provider
    // was only ever installed from the Node entry point, so bots on Workers
    // silently played the distilled model in spots the solves cover.
    installGtoLibraryHttpProvider({
      url: env.GTO_LIBRARY_URL,
      secret: env.GTO_LIBRARY_SECRET,
    });
  }

  async fetch(request: Request): Promise<Response> {
    try {
      if (request.headers.get("upgrade")?.toLowerCase() === "websocket") {
        return this.openWebSocket(request);
      }

      const url = new URL(request.url);
      switch (`${request.method} ${url.pathname}`) {
        case `POST ${GATE_ENTRY_PATH}`:
          return await this.gateEnter(request);
        case `GET ${GATE_ENTRY_PATH}`:
          return this.gateStatus(request);
        case `DELETE ${GATE_ENTRY_PATH}`:
          return this.gateLeave(request);
        case `GET ${GATE_ADMIN_PATH}`:
          return this.gateAdmin(request, false);
        case `POST ${GATE_ADMIN_PATH}`:
          return this.gateAdmin(request, true);
        case "GET /root":
          return new Response("api root");
        case "GET /json":
          return success({ name: "maxwin" });
        case "POST /register":
          return this.register(request);
        case "GET /currentroom":
          return this.currentRoom(request);
        case "GET /api/me/stats":
          return this.playerStats(request, url);
        case "GET /api/me/ai-replays":
          return this.aiReplayList(request);
        case "POST /createroom":
          return this.createRoom(request);
        case "POST /joinroom":
          return this.joinRoom(request);
        default:
          if (request.method === "GET" && url.pathname.startsWith("/api/ai-replays/")) {
            return this.publicAiReplay(url.pathname.slice("/api/ai-replays/".length));
          }
          return new Response("Not Found", { status: 404 });
      }
    } catch (error) {
      console.error("request failed", error);
      return errorResponse(error);
    }
  }

  private async gateEnter(request: Request): Promise<Response> {
    const now = Date.now();
    const visitor = request.headers.get("cf-connecting-ip") || "local";
    if (this.gateAttempts.blocked(visitor, now)) {
      return json({ code: -1, error: "cooldown" });
    }
    const { line } = await readJson(request);
    const secure = isSecure(request);

    if (
      typeof line === "string" &&
      gateSecretEquals(line.trim(), this.env.GATE_ADMIN_CODE || "")
    ) {
      const token = signGateToken(
        { kind: "admin", exp: now + GATE_ADMIN_TTL_MS },
        this.env.JWT_SECRET
      );
      const response = success({ next: GATE_ADMIN_PAGE });
      response.headers.append(
        "set-cookie",
        gateCookie(GATE_ADMIN_COOKIE, token, GATE_ADMIN_TTL_MS, secure)
      );
      return response;
    }

    const code = this.gateCodes.match(line, now);
    if (!code) {
      this.gateAttempts.fail(visitor, now);
      return json({ code: -1, error: "mismatch" });
    }
    // The pass ends with the code it was issued for, not 24h from now.
    const token = signGateToken(
      { kind: "pass", exp: code.expiresAt },
      this.env.JWT_SECRET
    );
    const response = success({ next: "reload" });
    response.headers.append(
      "set-cookie",
      gateCookie(
        GATE_PASS_COOKIE,
        token,
        code.expiresAt + GATE_GRACE_MS - now,
        secure
      )
    );
    return response;
  }

  private gateStatus(request: Request): Response {
    const { pass } = gateTokens(request, this.env.JWT_SECRET);
    return success({ state: gateState(pass, Date.now()) });
  }

  private gateLeave(request: Request): Response {
    const secure = isSecure(request);
    const response = success(null);
    response.headers.append(
      "set-cookie",
      gateCookie(GATE_PASS_COOKIE, "", 0, secure)
    );
    response.headers.append(
      "set-cookie",
      gateCookie(GATE_ADMIN_COOKIE, "", 0, secure)
    );
    return response;
  }

  private gateAdmin(request: Request, rotate: boolean): Response {
    const now = Date.now();
    const { admin } = gateTokens(request, this.env.JWT_SECRET);
    if (!isGateAdmin(admin, now)) {
      return new Response("Not Found", { status: 404 });
    }
    const code = rotate ? this.gateCodes.rotate(now) : this.gateCodes.current();
    return success({ code, now });
  }

  /** Whether this request may put its user into a room they are not in yet. */
  private mayEnterRooms(request: Request): boolean {
    const { pass } = gateTokens(request, this.env.JWT_SECRET);
    return gateState(pass, Date.now()) === "valid";
  }

  private async register(request: Request): Promise<Response> {
    const { name, password, avatar = "" } = await readJson(request);
    if (typeof name !== "string" || name.length === 0) {
      throw new Error("register name is empty");
    }
    if (name.includes("@")) {
      throw new Error("用户名不能有特殊字符");
    }
    if (typeof password !== "string" || password.length === 0) {
      throw new Error("password is empty");
    }

    // Preserve the original name+password session identity without exposing
    // the plaintext password in the decodable JWT payload.
    const credential = createHmac("sha256", this.env.JWT_SECRET)
      .update(`${name}\0${password}`)
      .digest("base64url");
    const token = jwt.sign({ name, credential }, this.env.JWT_SECRET);
    if (!userMap[token]) {
      userMap[token] = new User(token, name, String(avatar));
    }
    return success(token);
  }

  private currentRoom(request: Request): Response {
    const { token, name } = authenticatedUser(request, this.env.JWT_SECRET);
    return success(ensureUser(token, name).roomid || null);
  }

  private playerStats(request: Request, url: URL): Response {
    const { token } = authenticatedUser(request, this.env.JWT_SECRET);
    const requested = url.searchParams.get("window") || "100";
    const window = ([20, 50, 100, 500, 2000, 5000].includes(Number(requested))
      ? Number(requested)
      : 100) as AnalyticsWindow;
    return success(this.analytics.getReport(token, window));
  }

  private aiReplayList(request: Request): Response {
    const { token } = authenticatedUser(request, this.env.JWT_SECRET);
    return success(this.replays.listForToken(token));
  }

  private publicAiReplay(publicId: string): Response {
    const replay = this.replays.getPublic(publicId);
    if (!replay) return errorResponse("牌局复盘不存在或已过期");
    return success(replay);
  }

  private async createRoom(request: Request): Promise<Response> {
    if (!this.mayEnterRooms(request)) {
      return gateClosed();
    }
    const { token, name } = authenticatedUser(request, this.env.JWT_SECRET);
    ensureUser(token, name);
    const { sb, buyin } = await readJson(request);
    const room = createRoom(token, Number(sb), Number(buyin));
    return success(room.id);
  }

  private async joinRoom(request: Request): Promise<Response> {
    const { token, name } = authenticatedUser(request, this.env.JWT_SECRET);
    const user = ensureUser(token, name);
    const { roomid } = await readJson(request);
    // Returning to the room you are already seated in is never refused, so
    // an expired pass cannot strand a player mid-game.
    if (
      String(user.roomid || "") !== String(roomid) &&
      !this.mayEnterRooms(request)
    ) {
      return gateClosed();
    }
    userEnterRoom(token, String(roomid));
    return success(String(roomid));
  }

  private openWebSocket(request: Request): Response {
    const token = request.headers.get("sec-websocket-protocol") || "";
    const name = nameFromToken(token, this.env.JWT_SECRET);
    const { pass } = gateTokens(request, this.env.JWT_SECRET);
    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1] as CloudflarePokerWebSocket;

    server.accept();
    attachPokerWebSocket(server, token, name);
    server.addEventListener("message", (event: SocketMessageEvent) => {
      const message =
        typeof event.data === "string"
          ? event.data
          : new TextDecoder().decode(event.data);
      // ENTER_GAME is the one socket action that can seat a user in a new
      // room, so it gets the same check as POST /joinroom.
      if (
        gateState(pass, Date.now()) !== "valid" &&
        entersAnotherRoom(message, userMap[token]?.roomid)
      ) {
        server.send(
          JSON.stringify({ code: GATE_CLOSED_CODE, error: GATE_CLOSED_MESSAGE })
        );
        return;
      }
      handlePokerWebSocketMessage(server, message);
    });
    let detached = false;
    const detach = () => {
      if (!detached) {
        detached = true;
        detachPokerWebSocket(server, token);
      }
    };
    server.addEventListener("close", detach);
    server.addEventListener("error", detach);

    return new Response(null, {
      status: 101,
      webSocket: client,
      headers: {
        "sec-websocket-protocol": token,
      },
    } as ResponseInit & { webSocket: WebSocket });
  }
}

function entersAnotherRoom(message: string, currentRoomID?: string): boolean {
  try {
    const data = JSON.parse(message);
    return (
      data?.action === ActionType.ENTER_GAME &&
      String(data.roomid) !== String(currentRoomID || "")
    );
  } catch (error) {
    return false;
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const isWebSocket =
      request.headers.get("upgrade")?.toLowerCase() === "websocket";
    const poker = () =>
      env.POKER_SERVER.get(env.POKER_SERVER.idFromName("global")).fetch(request);

    if (url.pathname === GATE_ENTRY_PATH || url.pathname === GATE_ADMIN_PATH) {
      return poker();
    }
    if (url.pathname === "/robots.txt") {
      return new Response("User-agent: *\nAllow: /\n", {
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    }

    const now = Date.now();
    const tokens = gateTokens(request, env.JWT_SECRET);
    if (url.pathname === GATE_ADMIN_PAGE) {
      return gatePage(isGateAdmin(tokens.admin, now) ? studioHtml : heroHtml);
    }

    // Without a pass nothing of the app is reachable: not the shell, not the
    // bundles, not the API. Page-like URLs (including invite links, whose
    // query survives for after the pass is granted) show the landing page.
    if (gateState(tokens.pass, now) === "none") {
      const isApi =
        API_PATHS.has(url.pathname) || url.pathname.startsWith("/api/");
      if (isApi && !isWebSocket) {
        return gateClosed();
      }
      const isPage =
        !isWebSocket &&
        (request.method === "GET" || request.method === "HEAD") &&
        !/\.[a-z0-9]+$/i.test(url.pathname);
      return isPage
        ? gatePage(heroHtml)
        : new Response("Not Found", { status: 404 });
    }

    if (
      isWebSocket ||
      API_PATHS.has(url.pathname) ||
      url.pathname.startsWith("/api/ai-replays/")
    ) {
      return poker();
    }

    return env.ASSETS.fetch(request);
  },
};
