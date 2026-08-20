/**
 * 13x13 二维表：求解库给出的**整条范围**在当前节点上的行动策略。
 *
 * 和 PostflopRangeGrid 的区别是它画的东西完全不同：那张表画的是对手的继续
 * 范围（在/不在），这张画的是你自己范围里每一类手牌该怎么打。只有库服务的
 * 决策才有这份数据 —— 蒸馏网只回答英雄这一手，没有范围级策略可展示。
 *
 * 每个格子按混合频率横向分段上色，而不是只涂最高频的那个动作：求解出来的
 * 翻后策略普遍是混合的，只画 argmax 会把「60/40 过牌下注」显示得和「100%
 * 过牌」一模一样，而那正是这张表唯一值得看的信息。
 */
import type { PostflopAction, SolvedRangeStrategy } from "../../gto/postflop/types";

const RANKS = ["A", "K", "Q", "J", "T", "9", "8", "7", "6", "5", "4", "3", "2"];

export const ACTION_META: Record<PostflopAction, { label: string; color: string }> = {
  fold: { label: "弃牌", color: "#8a8f98" },
  check: { label: "过牌", color: "#64748b" },
  call: { label: "跟注", color: "#3b82f6" },
  bet: { label: "下注", color: "#22c55e" },
  raise: { label: "加注", color: "#f59e0b" },
  allin: { label: "全下", color: "#a855f7" },
};

/** 同一动作出现多档尺寸时（Bet(66)/Bet(132)），靠明暗区分大小。 */
function shade(color: string, index: number): string {
  if (index === 0) return color;
  const factor = Math.max(0.45, 1 - index * 0.22);
  const n = parseInt(color.slice(1), 16);
  const mix = (c: number) => Math.round(c * factor);
  return `rgb(${mix(n >> 16)}, ${mix((n >> 8) & 255)}, ${mix(n & 255)})`;
}

function handKeyAt(i: number, j: number): string {
  const a = RANKS[i];
  const b = RANKS[j];
  if (i === j) return a + b;
  return i < j ? `${a}${b}s` : `${b}${a}o`;
}

export default function PostflopStrategyGrid({
  strategy,
  heroHandKey,
}: {
  strategy: SolvedRangeStrategy;
  heroHandKey?: string;
}) {
  const byHand = new Map(strategy.cells.map((cell) => [cell.hand, cell]));

  // 同一个动作的第 n 档尺寸用第 n 级明暗，图例和格子必须用同一套颜色。
  const seen: Partial<Record<PostflopAction, number>> = {};
  const colors = strategy.actionLabels.map((entry) => {
    const rank = seen[entry.action] ?? 0;
    seen[entry.action] = rank + 1;
    return shade(ACTION_META[entry.action].color, rank);
  });
  const legend = strategy.actionLabels.map((entry, i) => ({
    color: colors[i],
    text:
      entry.sizeChips !== undefined
        ? `${ACTION_META[entry.action].label} ${entry.sizeChips}`
        : ACTION_META[entry.action].label,
  }));

  return (
    <div className="range-grid">
      <div className="range-grid__row range-grid__row--header">
        <span className="range-grid__rank" />
        {RANKS.map((rank) => (
          <span className="range-grid__rank" key={rank}>
            {rank}
          </span>
        ))}
      </div>
      {RANKS.map((rowRank, i) => (
        <div className="range-grid__row" key={rowRank}>
          <span className="range-grid__rank">{rowRank}</span>
          {RANKS.map((colRank, j) => {
            const handKey = handKeyAt(i, j);
            const cell = byHand.get(handKey);
            const isHero = heroHandKey === handKey;

            if (!cell) {
              return (
                <span
                  key={colRank}
                  className={`range-grid__cell is-out ${isHero ? "is-hero" : ""}`}
                  style={{ background: "#2b3338" }}
                  title={`${handKey}：不在到达范围内`}
                >
                  {handKey}
                </span>
              );
            }

            // 频率直接铺成横向色带，格子本身就是那手牌的混合策略。
            let at = 0;
            const stops: string[] = [];
            cell.freqs.forEach((freq, k) => {
              if (freq <= 0) return;
              const to = at + freq * 100;
              stops.push(`${colors[k]} ${at.toFixed(1)}%`, `${colors[k]} ${to.toFixed(1)}%`);
              at = to;
            });
            const mix = cell.freqs
              .map((freq, k) => ({ freq, text: legend[k].text }))
              .filter((x) => x.freq > 0.005)
              .sort((a, b) => b.freq - a.freq)
              .map((x) => `${x.text} ${Math.round(x.freq * 100)}%`)
              .join(" / ");

            return (
              <span
                key={colRank}
                className={`range-grid__cell is-in-range ${isHero ? "is-hero" : ""}`}
                style={{
                  background: stops.length
                    ? `linear-gradient(to right, ${stops.join(", ")})`
                    : "#2b3338",
                }}
                title={`${handKey} · ${cell.combos} 组合 · ${mix}`}
              >
                {handKey}
              </span>
            );
          })}
        </div>
      ))}
      <div className="range-grid__legend">
        {legend.map((item) => (
          <span className="range-grid__legend-item" key={item.text}>
            <i style={{ background: item.color }} />
            {item.text}
          </span>
        ))}
        <span className="range-grid__legend-item">
          <i style={{ background: "#2b3338" }} />
          不在到达范围
        </span>
        <span className="range-grid__legend-item">
          <i className="is-hero-dot" />
          你的手牌（黄框）
        </span>
      </div>
    </div>
  );
}
