import { fireEvent, render, screen, within } from "@testing-library/react";
import type { GtoLogEntry } from "../../ApiType";
import { getPostflopAdvice } from "../../gto/postflop/advice";
import { getPreflopAdvice } from "../../gto/preflop/advice";
import { cardToId } from "../../gto/postflop/cards";
import type {
  PostflopAdvice,
  PostflopSituation,
} from "../../gto/postflop/types";
import GtoAdviceCard from "./GtoAdviceCard";
import GameHistory from "./GameHistory";

let mockState: any;

jest.mock("../../app/hooks", () => ({
  useAppSelector: (selector: (state: any) => unknown) => selector(mockState),
}));

jest.mock("../../app/websocket", () => ({
  ws_sendMessage: jest.fn(),
}));

const c = (num: number, suit: string) => cardToId({ num, suit });

function postflopSituation(
  over: Partial<PostflopSituation> = {}
): PostflopSituation {
  return {
    street: "flop",
    heroCards: [c(14, "h"), c(13, "h")],
    board: [c(9, "d"), c(7, "h"), c(2, "c")],
    pot: 120,
    currentBet: 0,
    heroBet: 0,
    toCall: 0,
    heroRemaining: 980,
    bigBlind: 2,
    effectiveStackBB: 100,
    activeVillainCount: 1,
    heroInPosition: true,
    isPreflopAggressor: true,
    preflopHasRaise: true,
    threeBetPot: false,
    streetBetCount: 0,
    facedRaiseThisStreet: false,
    ...over,
  };
}

const ACTION_COLORS: Record<string, string> = {
  fold: "#8a8f98",
  check: "#64748b",
  call: "#3b82f6",
  bet: "#22c55e",
  raise: "#f59e0b",
  allin: "#a855f7",
};

function postflopEntry(
  over: Partial<PostflopSituation> = {}
): GtoLogEntry {
  return {
    type: "gto",
    text: "GTO 翻牌建议",
    data: getPostflopAdvice(postflopSituation(over)),
    actingId: "p1",
    handSeq: 1,
  };
}

function preflopEntry(): GtoLogEntry {
  return {
    type: "gto",
    text: "GTO 翻前建议",
    data: getPreflopAdvice({
      playerCount: 6,
      heroPosition: "BTN",
      effectiveStackBB: 100,
      scenario: "unopened",
      heroHand: "AhKh",
    }),
    actingId: "p1",
    handSeq: 1,
  };
}

describe("GtoAdviceCard 全局折叠", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it("默认折叠条显示 GTO + 短街道名 + 结论", () => {
    render(<GtoAdviceCard entry={postflopEntry()} globalCollapsed />);
    expect(screen.getByText("GTO")).toBeInTheDocument();
    expect(screen.getByText("翻牌")).toBeInTheDocument();
    expect(screen.queryByText("Flop(翻牌) 建议")).not.toBeInTheDocument();
    expect(screen.queryByText(/建议/)).not.toBeInTheDocument();
  });

  it("翻前折叠条用短街道名“翻前”，并直接给出建议动作", () => {
    render(<GtoAdviceCard entry={preflopEntry()} globalCollapsed />);
    expect(screen.getByText("翻前")).toBeInTheDocument();
    // 折叠态就能看到结论，不用展开
    expect(screen.getByText(/加注/)).toBeInTheDocument();
  });

  it("展开态边框颜色与推荐行动字体颜色一致", () => {
    const entry = postflopEntry();
    const { container } = render(
      <GtoAdviceCard entry={entry} globalCollapsed={false} />
    );
    const card = container.querySelector(
      ".gto-advice-card"
    ) as HTMLElement;
    expect(card.style.borderColor).toBe(
      ACTION_COLORS[entry.data.kind === "postflop" ? entry.data.recommended : ""]
    );
  });

  it("展开态显示每手相关信息，通用说明默认折叠可展开", () => {
    const entry = postflopEntry();
    // 近似说明的措辞跟着 trust 走（网络 / 规则 / 启发式各不相同），
    // 这里取建议自己给出的那一条，避免把文案写死在断言里。
    const limitation = (entry.data as PostflopAdvice).limitations[0];
    render(<GtoAdviceCard entry={entry} globalCollapsed={false} />);

    // 每手相关的信息直接可见
    expect(screen.getByText(/牌面：/)).toBeInTheDocument();
    expect(screen.getByText(/手牌类别：/)).toBeInTheDocument();
    expect(screen.getByText(/对继续范围权益/)).toBeInTheDocument();
    // 卡片短的时候不重复结论，底部行动建议只在范围表展开后出现
    expect(screen.queryByTestId("gto-bottom-action")).not.toBeInTheDocument();
    expect(screen.queryByText("实际情况偏移建议")).not.toBeInTheDocument();

    // 通用说明（频率条解释 + 名词解释 + 近似说明）默认折叠
    expect(screen.getByText("通用说明")).toBeInTheDocument();
    expect(screen.queryByText(/频率条/)).not.toBeInTheDocument();
    expect(screen.queryByText("名词解释")).not.toBeInTheDocument();
    expect(
      screen.queryByText(limitation, { exact: false })
    ).not.toBeInTheDocument();

    fireEvent.click(screen.getByText("通用说明"));
    expect(screen.getByText(/频率条/)).toBeInTheDocument();
    expect(screen.getByText("实际情况偏移建议")).toBeInTheDocument();
    expect(screen.getByText("名词解释")).toBeInTheDocument();
    expect(screen.getByText("有效筹码")).toBeInTheDocument();
    expect(screen.getByText(limitation, { exact: false })).toBeInTheDocument();
  });

  it("翻前范围表默认折叠，展开后底部才重复行动建议", () => {
    render(<GtoAdviceCard entry={preflopEntry()} globalCollapsed={false} />);

    // 默认只给结论，13×13 范围表收起
    expect(screen.queryByTestId("gto-bottom-action")).not.toBeInTheDocument();
    expect(screen.queryByText("牌力")).not.toBeInTheDocument();

    fireEvent.click(screen.getByText("手牌范围表"));
    expect(screen.getByText("牌力")).toBeInTheDocument();
    const bottomAction = screen.getByTestId("gto-bottom-action");
    expect(within(bottomAction).getByText("行动建议")).toBeInTheDocument();
    expect(within(bottomAction).getByText(/加注/)).toBeInTheDocument();
  });

  it("继续范围明细以二维表展示，默认折叠可展开", () => {
    const entry = postflopEntry();
    render(<GtoAdviceCard entry={entry} globalCollapsed={false} />);

    // 入口一直在，但表格默认收起，避免一张卡吃掉整个面板
    expect(screen.getByText(/继续范围明细/)).toBeInTheDocument();
    expect(screen.queryByText("不在范围")).not.toBeInTheDocument();

    fireEvent.click(screen.getByText(/继续范围明细/));
    expect(
      screen.getByText("继续范围（颜色越深组合越多）")
    ).toBeInTheDocument();
    expect(screen.getByText("不在范围")).toBeInTheDocument();
    // 卡片被撑长后，底部重复一次结论
    expect(screen.getByTestId("gto-bottom-action")).toBeInTheDocument();
  });

  it("眼睛图标控制全局展开/折叠并持久化到 localStorage", () => {
    const entry = postflopEntry();
    mockState = {
      gamehistory: { logs: [entry] },
      room: { game: { handSeq: 1, acting: "p1" } },
    };
    render(<GameHistory />);

    // 默认折叠
    expect(screen.getByText("翻牌")).toBeInTheDocument();
    expect(screen.queryByText("Flop(翻牌) 建议")).not.toBeInTheDocument();

    // 点击眼睛展开，写入本地
    fireEvent.click(screen.getByRole("button", { name: "展开 GTO 建议" }));
    expect(screen.getByText("Flop(翻牌) 建议")).toBeInTheDocument();
    expect(localStorage.getItem("gtoAdviceCollapsed")).toBe("0");

    // 再次点击折叠
    fireEvent.click(screen.getByRole("button", { name: "折叠 GTO 建议" }));
    expect(screen.queryByText("Flop(翻牌) 建议")).not.toBeInTheDocument();
    expect(localStorage.getItem("gtoAdviceCollapsed")).toBe("1");
  });

  it("本地已保存展开状态时，新卡片默认展开", () => {
    localStorage.setItem("gtoAdviceCollapsed", "0");
    mockState = {
      gamehistory: { logs: [postflopEntry()] },
      room: { game: { handSeq: 1, acting: "p1" } },
    };
    render(<GameHistory />);
    expect(screen.getByText("Flop(翻牌) 建议")).toBeInTheDocument();
  });
});


describe("范围行动表：只有库服务的建议才有", () => {
  const SOLVED: NonNullable<PostflopAdvice["solvedRangeStrategy"]> = {
    player: "OOP",
    actions: ["Check", "Bet(132)"],
    actionLabels: [
      { action: "check", label: "Check" },
      { action: "bet", label: "Bet(132)", sizeChips: 40 },
    ],
    cells: [
      { hand: "AA", combos: 6, freqs: [0.1, 0.9] },
      { hand: "AKs", combos: 4, freqs: [0.55, 0.45] },
      { hand: "72o", combos: 12, freqs: [1, 0] },
    ],
  };

  function entryWith(
    strategy?: PostflopAdvice["solvedRangeStrategy"]
  ): GtoLogEntry {
    const base = postflopEntry();
    return {
      ...base,
      data: { ...(base.data as PostflopAdvice), solvedRangeStrategy: strategy },
    };
  }

  it("蒸馏模型的建议不显示这张表", () => {
    // 没有这份数据就没有这一节 —— 网络只回答英雄那一手，没有范围级策略。
    render(<GtoAdviceCard entry={entryWith(undefined)} />);
    expect(screen.queryByText(/范围行动表/)).toBeNull();
  });

  it("库服务的建议多出一张范围行动表，默认收起", () => {
    render(<GtoAdviceCard entry={entryWith(SOLVED)} />);
    const toggle = screen.getByText(/范围行动表 · GTO 求解（3 类手牌）/);
    // 折叠着的时候格子不应该已经在 DOM 里，否则卡片一打开就被撑长。
    expect(screen.queryByTitle(/AKs · 4 组合/)).toBeNull();
    fireEvent.click(toggle);
    expect(screen.getByTitle(/AKs · 4 组合 · 过牌 55% \/ 下注 40 45%/)).toBeTruthy();
  });

  it("行动分布与加注数量照常显示，表是加出来的不是替换掉的", () => {
    // 用户要的是「也显示行动分布概率和加注数量」，两种来源都得有。
    render(<GtoAdviceCard entry={entryWith(SOLVED)} />);
    expect(screen.getByText(/行动频率分布/)).toBeTruthy();
    expect(screen.getByText(/范围行动表/)).toBeTruthy();
  });

  it("不在到达范围的手牌标出来，而不是留白让人以为是弃牌", () => {
    render(<GtoAdviceCard entry={entryWith(SOLVED)} />);
    fireEvent.click(screen.getByText(/范围行动表/));
    expect(screen.getByTitle("KK：不在到达范围内")).toBeTruthy();
  });
});
