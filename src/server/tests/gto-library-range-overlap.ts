/**
 * 游戏的翻前表把哪些手牌送到翻牌，库对其中多少有解？
 *
 * 这是「库为什么只接管 0.9% 的决策」里最没被查过的一环。之前量过两条损耗：
 * 翻前就结束（82%）、筹码漂移（深度闸门）。剩下这条是**手牌不在范围里** ——
 * 库只对它自己假设的翻前范围有解，而游戏用的是另一张表：
 *
 *   游戏机器人的翻前决策  → GreenCharts2024（6-max，src/gto/preflop）
 *   库里 S1/S2/S3 的范围  → gto-poker-overlay 移植进 scenarios.rs（单挑）
 *
 * 两张表不是同一份数据。所以哪怕局面同形、深度也对，手牌仍可能落在库的
 * 范围之外 —— 那时库无解，只能回落。
 *
 * 这里量的就是那个重合度：以六人桌 BTN 开池 / BB 跟注（唯一高频的同形底池）
 * 为例，按组合数加权算出双方各有多大比例落在库的范围里。
 *
 * 用法：npx ts-node src/server/tests/gto-library-range-overlap.ts
 */
import { normalizeCell, resolveChart } from "../../gto/preflop/lookup";
import type { ChartPosition } from "../../gto/preflop/types";
import { getGtoLibraryClient, resetGtoLibraryClient } from "../gto-library/client";

const RANKS = "23456789TJQKA";

/** 169 个手牌类型 → 该类型的组合数（对子 6、同花 4、非同花 12）。 */
function comboCount(type: string): number {
  if (type.length === 2) return 6;
  return type.endsWith("s") ? 4 : 12;
}

function allHandTypes(): string[] {
  const out: string[] = [];
  for (let i = 12; i >= 0; i -= 1) {
    for (let j = 12; j >= 0; j -= 1) {
      const hi = RANKS[Math.max(i, j)];
      const lo = RANKS[Math.min(i, j)];
      if (i === j) out.push(`${hi}${lo}`);
      else if (i > j) out.push(`${hi}${lo}s`);
      else out.push(`${hi}${lo}o`);
    }
  }
  return Array.from(new Set(out));
}

/** 库的组合表（真实花色）→ 每个手牌类型有多少个组合在范围里。 */
function combosToTypes(combos: string[]): Record<string, number> {
  const out: Record<string, number> = {};
  combos.forEach((c) => {
    const a = c.slice(0, 2);
    const b = c.slice(2);
    const ra = RANKS.indexOf(a[0].toUpperCase());
    const rb = RANKS.indexOf(b[0].toUpperCase());
    const [hi, lo] = ra >= rb ? [a, b] : [b, a];
    const key =
      hi[0].toUpperCase() === lo[0].toUpperCase()
        ? `${hi[0].toUpperCase()}${lo[0].toUpperCase()}`
        : `${hi[0].toUpperCase()}${lo[0].toUpperCase()}${
            a[1].toLowerCase() === b[1].toLowerCase() ? "s" : "o"
          }`;
    out[key] = (out[key] || 0) + 1;
  });
  return out;
}

/**
 * 图表里某个位置进入底池的频率（按手牌类型）。
 * `wanted` 是算作「进入底池」的动作。
 */
function chartFrequencies(
  scenario: "unopened" | "vs-open",
  hero: ChartPosition,
  villain: ChartPosition | undefined,
  wanted: Array<"raise" | "call">
): Record<string, number> {
  const { chart } = resolveChart(scenario, hero, villain);
  const freq: Record<string, number> = {};
  if (!chart) return freq;
  allHandTypes().forEach((type) => {
    const cell = normalizeCell(chart[type]);
    // weight 是「该类型有多大比例的组合在范围里」(0-100)，
    // actions 是在范围内那部分的动作切分 (0-100)。两者相乘才是进池频率。
    const share = (cell.weight || 0) / 100;
    const split =
      wanted.reduce((sum, action) => sum + (cell.actions[action] || 0), 0) / 100;
    const f = share * split;
    if (f > 0) freq[type] = f;
  });
  return freq;
}

async function main() {
  const client = getGtoLibraryClient();
  // 任取一个牌面：组合表只跟剧本与该牌面的挡牌有关，重合度的结论不依赖具体面。
  const combos = await client.combos("Td9d6h", "S1");
  if (!combos) {
    console.error("策略库不可用");
    process.exit(1);
  }

  const libIp = combosToTypes(combos.ip); // 库里的开池方（单挑小盲）
  const libOop = combosToTypes(combos.oop); // 库里的跟注方（大盲）

  const sides: Array<{
    label: string;
    chart: Record<string, number>;
    lib: Record<string, number>;
  }> = [
    {
      label: "IP  游戏 BTN 开池  vs  库 单挑SB 开池",
      chart: chartFrequencies("unopened", "BTN", undefined, ["raise"]),
      lib: libIp,
    },
    {
      label: "OOP 游戏 BB 跟BTN   vs  库 单挑BB 跟注",
      chart: chartFrequencies("vs-open", "BB", "BTN", ["call"]),
      lib: libOop,
    },
  ];

  console.log(
    "\n=== 翻前表 × 库范围 的重合度（六人桌 BTN 开池 / BB 跟注）===\n" +
      "「进入底池」按图表频率加权；库那侧只看组合在不在范围里（有解 / 无解）。\n"
  );

  for (const { label, chart, lib } of sides) {
    let inRange = 0;
    let outOfRange = 0;
    const worst: Array<[string, number]> = [];
    Object.entries(chart).forEach(([type, f]) => {
      const weight = f * comboCount(type);
      // 库里该类型有多少组合有解（挡牌会让个别组合缺席，按比例折算）
      const covered = (lib[type] || 0) / comboCount(type);
      inRange += weight * Math.min(1, covered);
      const missing = weight * (1 - Math.min(1, covered));
      outOfRange += missing;
      if (missing > 0) worst.push([type, missing]);
    });
    const total = inRange + outOfRange;
    worst.sort((a, b) => b[1] - a[1]);
    console.log(`${label}`);
    console.log(
      `  进入底池的组合权重 ${total.toFixed(1)}；` +
        `库有解 ${inRange.toFixed(1)}（${((inRange / total) * 100).toFixed(1)}%）、` +
        `无解 ${outOfRange.toFixed(1)}（${((outOfRange / total) * 100).toFixed(1)}%）`
    );
    if (worst.length) {
      console.log(
        `  落在库外最多的类型: ${worst
          .slice(0, 12)
          .map(([t, w]) => `${t}(${w.toFixed(0)})`)
          .join(" ")}`
      );
    }
    console.log("");
  }

  console.log(
    "判读：两侧都在范围内，库才可能接管这一手。把两侧的「有解」比例相乘，\n" +
      "就是这个底池类型上「手牌进得了库」的上限 —— 再乘同形率与深度容差，\n" +
      "才是最终的接管率。"
  );
  resetGtoLibraryClient();
  process.exit(0);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
