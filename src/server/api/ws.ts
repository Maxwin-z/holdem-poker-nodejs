import type { Context } from "koa";
import * as jwt from "jsonwebtoken";
import { secret } from "../config";
import {
  pauseGame,
  roomMap,
  startGame,
  userBet,
  userEnterRoom,
  userFold,
  userHangup,
  userLeaveRoom,
  userMap,
  userOverTime,
  userReady,
  userRunItOut,
  userSetSettleTimes,
  userShowHands,
  userWatch,
  userSendMessage,
  userSetNextBuyIn,
  userRequestGtoAdvice,
  addBot,
  removeBot,
  setBotAutoReveal,
  setFixedDepth,
} from "../service";
import User, { Token } from "../service/User";
import Room, { Game, RoomID } from "../service/Room";
import { scheduleGameStateFlush } from "../persistence";
import {
  ActionType,
  SimpleChipsRecord,
  SimpleGame,
  SimpleRoom,
  SimpleRoomChipsRecords,
  SimpleSelf,
  SimpleUser,
} from "../../ApiType";

export interface PokerWebSocket {
  name?: string;
  token?: string;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

export interface ActionBase {
  action: ActionType;
  [x: string]: any;
}

function send2client(ws: PokerWebSocket, data: any) {
  ws.send(JSON.stringify(data));
}

function sendError(ws: PokerWebSocket, error: string) {
  send2client(ws, {
    code: -1,
    error,
  });
}

export function send2user(token: Token, data: any) {
  const self = getSimpleSelf(token);
  data = Object.assign({}, data, { self });
  userMap[token].wss.forEach((ws) => {
    send2client(ws, data);
  });
}

export function send2all(roomid: RoomID, data: any) {
  roomMap[roomid].users.forEach((t) => send2user(t, data));
}

// eslint-disable-next-line import/no-anonymous-default-export
export function attachPokerWebSocket(
  websocket: PokerWebSocket,
  token: Token,
  user: string
) {
  if (!userMap[token]) {
    userMap[token] = new User(token, user, "");
  }
  websocket.name = user;
  websocket.token = token;
  userMap[token].addWebsocket(websocket);
  console.log("client connect", user);
  scheduleGameStateFlush();
}

export function handlePokerWebSocketMessage(
  websocket: PokerWebSocket,
  message: string
) {
  try {
    let data: ActionBase | null = null;
    try {
      data = JSON.parse(message);
    } catch (e) {
      send2client(websocket, {
        code: -1,
        error: `${e}`,
      });
    }
    if (!data) {
      return;
    }
    handle(websocket, data);
  } catch (e) {
    console.log("server catch error", e);
    sendError(websocket, `${e}`);
  } finally {
    // Handlers throw strings midway through mutating state, so snapshot
    // whatever actually landed rather than only the happy path.
    scheduleGameStateFlush();
  }
}

export function detachPokerWebSocket(websocket: PokerWebSocket, token: Token) {
  console.log("client closed");
  const user = userMap[token];
  if (user) {
    const becameOffline = user.removeWebSocket(websocket);
    if (user.roomid) {
      if (becameOffline) {
        roomMap[user.roomid]?.game.handleUserDisconnected(token);
      }
      publish2all(user.roomid);
    }
  }
  scheduleGameStateFlush();
}

export default async (ctx: Context) => {
  const token = ctx.request.header["sec-websocket-protocol"]?.toString() || "";
  let websocket: PokerWebSocket | null = null;
  try {
    const user = jwt.verify(token.toString(), secret).toString().split("@")[0];
    websocket = ctx.websocket;
    attachPokerWebSocket(websocket, token, user);
  } catch (e) {
    ctx.websocket.send("invalid token");
    ctx.websocket.close();
  }

  if (!websocket) {
    return;
  }

  ctx.websocket.on("message", (msg: string | { toString(): string }) => {
    handlePokerWebSocketMessage(
      websocket!,
      typeof msg === "string" ? msg : msg.toString()
    );
  });
  ctx.websocket.on("close", () => {
    detachPokerWebSocket(websocket!, token);
    websocket = null;
  });
};

function handle(ws: PokerWebSocket, data: ActionBase) {
  const token = ws.token!;
  console.log("handle", ws.name, data);
  switch (data.action) {
    case ActionType.ENTER_GAME:
      userEnterRoom(token, data.roomid);
      break;
    case ActionType.START_GAME:
      startGame(token);
      break;
    case ActionType.PAUSE_GAME:
      pauseGame(token);
      break;
    case ActionType.BET:
      userBet(token, data.chips);
      break;
    case ActionType.FOLD:
      userFold(token);
      break;
    case ActionType.HANGUP:
      userHangup(token);
      break;
    case ActionType.LEAVE:
      userLeaveRoom(token);
      break;
    case ActionType.READY:
      userReady(token);
      break;
    case ActionType.OVERTIME:
      userOverTime(token);
      break;
    case ActionType.WATCH:
      userWatch(token, data.watch);
      break;
    case ActionType.SET_NEXT_BUY_IN:
      userSetNextBuyIn(token, data.chips);
      break;
    case ActionType.SHOW_HANDS:
      userShowHands(token, data.index);
      break;
    case ActionType.SET_SETTLE_TIMES:
      userSetSettleTimes(token, data.times);
      break;
    case ActionType.RUN_IT_OUT:
      userRunItOut(token);
      break;
    case ActionType.SEND_MESSAGE:
      userSendMessage(token, data.message);
      break;
    case ActionType.GTO_ADVICE:
      userRequestGtoAdvice(token);
      break;
    case ActionType.ADD_BOT:
      addBot(token, data.style, data.engine);
      break;
    case ActionType.REMOVE_BOT:
      removeBot(token, data.botId);
      break;
    case ActionType.SET_BOT_AUTO_REVEAL:
      setBotAutoReveal(token, data.enabled);
      break;
    case ActionType.SET_FIXED_DEPTH:
      setFixedDepth(token, data.enabled);
      break;
  }
  if (data.action !== ActionType.LEAVE) {
    publish(token, data, ws);
  }
}

function sum(arr: number[]): number {
  return arr.reduce((a, b) => a + b, 0);
}

function getSimpleRoom(room: Room): SimpleRoom {
  const buyInBounds = room.getBuyInBounds();
  return {
    roomid: room.id,
    isGaming: room.isGaming,
    minBuyIn: buyInBounds.min,
    maxBuyIn: buyInBounds.max,
    botAutoReveal: room.botAutoReveal,
    fixedDepth: room.fixedDepth,
    users: room.users.map((t) => getSimpleUser(t)),
  };
}

function getSimpleChipsRecords(room: Room): SimpleRoomChipsRecords {
  return {
    roomid: room.id,
    chipsRecords: room.chipsRecords.map((cr) => ({
      id: cr.id,
      name: cr.name,
      chips: cr.chips,
      buyIn: cr.buyIn,
    })),
  };
}

function getSimpleGame(game: Game): SimpleGame {
  if (!game) {
    return {
      boardCards: [],
      pots: 0,
      acting: "",
      preBet: 0,
      bb: 0,
    isSettling: false,
    nextGameTime: 0,
    raiseUser: "",
    raiseBet: 0,
    raiseBetDiff: 0,
    userCount: 0,
    handSeq: 0,
  };
  }
  const actingUser =
    game.sortedUsers.filter((t) => userMap[t].isActing)[0] || null;
  const preBet = Math.max(
    ...game.sortedUsers.map((t) => userMap[t].bets[game.round])
  );
  return {
    boardCards: game.boardCards,
    pots: sum(game.sortedUsers.map((t) => sum(userMap[t].bets))),
    acting: actingUser ? userMap[actingUser].chipsRecordID : "",
    preBet,
    bb: game.smallBlind * 2,
    isSettling: game.isSettling,
    nextGameTime: game.nextGameTime,
    raiseUser: game.raiseUser,
    raiseBet: game.raiseBet,
    raiseBetDiff: game.raiseBetDiff,
    userCount: game.sortedUsers.length,
    handSeq: game.handSeq,
  };
}

function getSimpleUser(token: Token): SimpleUser {
  const user = userMap[token];
  const room = roomMap[user.roomid];
  return {
    id: user.chipsRecordID,
    name: user.name,
    avatar: user.avatar,
    hasCards: user.hands.length > 0,
    isRoomOwner: user.isRoomOwner,
    isOffline: user.isOffline,
    isReady: user.isReady,
    isFoled: user.isFolded,
    isAllIn: user.isAllIn,
    isActing: user.isActing,
    isWinner: user.isWinner,
    isInCurrentGame: user.isInCurrentGame,
    isSpectator: user.isSpectator,
    isBot: user.isBot,
    botStyle: user.isBot ? user.botStyleSelection : undefined,
    // SimpleUser declares it and BotManager renders it, but nothing ever sent
    // it — so the engine tag in the bot list was blank for every bot since the
    // feature shipped, and there was no way to see which brain a bot was using.
    botEngine: user.isBot ? user.botEngine : undefined,
    pendingBotRemoval: user.pendingBotRemoval,
    actionEndTime: user.actionEndTime,
    actionTimeLimit: user.actionTimeLimit,
    actionName: user.actionName,
    hands:
      user.shouldShowHand || user.forceRevealHands
        ? user.hands
        : [null, null],
    maxCards: user.shouldShowHand ? user.maxCards : [],
    profits: user.profits,
    position: user.positon,
    handsType: user.shouldShowHand ? user.handsType : "",

    stack: user.stack - sum(user.bets),
    bet: room.game ? user.bets[room.game.round] : 0,
  };
}

function getSimpleSelf(token: Token): SimpleSelf {
  const user = userMap[token];
  const game = roomMap[user.roomid]?.game;
  return {
    id: user.chipsRecordID,
    hands: user.hands,
    handsType: user.handsType,
    nextBuyIn: user.nextBuyIn,
    runItOutBoardCards: game?.getRunItOutBoardCards(token) || [],
  };
}

export function publish(token: Token, data: ActionBase, ws: PokerWebSocket) {
  const user = userMap[token];
  const action = data.action;
  if (!user) {
    return sendError(ws, "user not exists");
  }
  const room = roomMap[user.roomid];
  if (!room) {
    return sendError(ws, "not in room");
  }

  const simpleGame = getSimpleGame(room.game);
  const simpleRoom = getSimpleRoom(room);
  const simpleUser = getSimpleUser(token);

  switch (action) {
    case ActionType.ENTER_GAME:
    case ActionType.START_GAME:
    case ActionType.BET:
    case ActionType.FOLD:
    case ActionType.OVERTIME:
    case ActionType.WATCH:
      send2all(room.id, {
        game: simpleGame,
        room: simpleRoom,
      });
      break;
    case ActionType.RUN_IT_OUT:
      send2all(room.id, {
        game: simpleGame,
        room: simpleRoom,
        chips: getSimpleChipsRecords(room),
      });
      break;
    case ActionType.READY:
      send2all(room.id, {
        room: simpleRoom,
        chips: getSimpleChipsRecords(room),
      });
      break;
    case ActionType.HANGUP:
      send2all(room.id, {
        user: simpleUser,
      });
      break;
    case ActionType.SET_NEXT_BUY_IN:
      send2user(token, {});
      break;
    case ActionType.LEAVE:
      send2all(room.id, {
        game: simpleGame,
      });
      break;
    case ActionType.PAUSE_GAME:
    case ActionType.ADD_BOT:
    case ActionType.REMOVE_BOT:
    case ActionType.SET_BOT_AUTO_REVEAL:
      send2all(room.id, {
        room: simpleRoom,
        game: simpleGame,
        chips: getSimpleChipsRecords(room),
      });
      break;
  }
}

export function publish2all(roomid: RoomID) {
  const room = roomMap[roomid];
  const simpleGame = getSimpleGame(room.game);
  const simpleRoom = getSimpleRoom(room);
  send2all(room.id, {
    game: simpleGame,
    room: simpleRoom,
    chips: getSimpleChipsRecords(room),
  });
}

export function publishLog2all(roomid: RoomID, logs: string[]) {
  send2all(roomid, {
    logs,
  });
}
