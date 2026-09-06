//! Solve a spot natively (multi-threaded, any storage mode) and dump per-combo EV tables
//! at chosen decision nodes as JSON — the same numbers the wasm `SolutionHandle` exposes
//! (`strategy`, `combos`, `combo_ev_weights`, `combo_evs` at every action child), but
//! without serializing the whole solution, so it also works on flop trees whose JSON
//! would run to gigabytes.
//!
//! ```text
//! cargo run -p engine --release --example ev_table -- <config.toml> <threads> <f32|i16> <report_every> <out.json> [line ...]
//! ```
//!
//! A line is a comma-separated list of steps from the root: `check`, `call`, `fold`,
//! `allin`, `bet:PCT`, `raise:PCT` where `PCT` is a percent of pot and the nearest
//! offered size is taken. The empty line (`""`) is the root.

use std::collections::HashMap;
use std::time::Instant;

use engine::br::{self, StrategyProfile};
use engine::cards;
use engine::cfr::{DcfrParams, Solver, StorageMode};
use engine::config::SolveConfig;
use engine::game::Game;
use engine::nlhe::NlheGame;
use engine::tree::{Action, ActionLabel, GameTree, NodeKind, NO_CHILD};
use serde_json::{json, Value};

#[derive(Clone, Copy)]
enum Edge {
    Action(u32),
    Chance(u32),
}

fn parents_of(tree: &GameTree) -> Vec<Option<(u32, Edge)>> {
    let mut parents = vec![None; tree.len()];
    for idx in 0..tree.len() as u32 {
        match &tree.node(idx).kind {
            NodeKind::Decision { actions, .. } => {
                for (a, act) in actions.iter().enumerate() {
                    parents[act.child as usize] = Some((idx, Edge::Action(a as u32)));
                }
            }
            NodeKind::Chance { child_for_card, .. } => {
                let mut k = 0u32;
                for &child in child_for_card.iter() {
                    if child != NO_CHILD {
                        parents[child as usize] = Some((idx, Edge::Chance(k)));
                        k += 1;
                    }
                }
            }
            NodeKind::Terminal(_) => {}
        }
    }
    parents
}

fn path_to(parents: &[Option<(u32, Edge)>], node: u32) -> Vec<(u32, Edge)> {
    let mut path = Vec::new();
    let mut cur = node;
    while let Some((parent, edge)) = parents[cur as usize] {
        path.push((parent, edge));
        cur = parent;
    }
    path.reverse();
    path
}

/// `player`'s reach vector at `node` (see the wasm bindings for the convention).
fn reach(
    game: &NlheGame,
    solver: &Solver<NlheGame>,
    parents: &[Option<(u32, Edge)>],
    node: u32,
    player: u8,
    with_chance_weight: bool,
) -> Vec<f32> {
    let mut cur = game.root_weights(player).to_vec();
    for (n, edge) in path_to(parents, node) {
        match edge {
            Edge::Action(a) => {
                let NodeKind::Decision { player: mover, .. } = &game.tree().node(n).kind else {
                    continue;
                };
                if *mover != player {
                    continue;
                }
                let strategy = solver.average_strategy(n);
                let width = cur.len();
                let base = a as usize * width;
                for (i, w) in cur.iter_mut().enumerate() {
                    *w *= strategy[base + i];
                }
            }
            Edge::Chance(k) => {
                let edge = game.chance_outcome(n, k as usize);
                let map = edge.parent_of_child[player as usize];
                let weight = if with_chance_weight { edge.weight } else { 1.0 };
                cur = map.iter().map(|&p| cur[p as usize] * weight).collect();
            }
        }
    }
    cur
}

fn action_percent(tree: &GameTree, node: u32, player: u8, actions: &[Action], action: &Action) -> Option<f64> {
    let n = tree.node(node);
    match action.label {
        ActionLabel::Bet(amount) => Some(100.0 * amount / n.pot),
        ActionLabel::Raise(_) => {
            let call = actions.iter().find(|a| matches!(a.label, ActionLabel::Call))?;
            let post_call_pot = tree.node(call.child).pot;
            let to_call = post_call_pot - n.pot;
            let added = n.stacks[player as usize] - tree.node(action.child).stacks[player as usize];
            Some(100.0 * (added - to_call) / post_call_pot)
        }
        _ => None,
    }
}

fn label_name(l: ActionLabel) -> &'static str {
    match l {
        ActionLabel::Fold => "fold",
        ActionLabel::Check => "check",
        ActionLabel::Call => "call",
        ActionLabel::Bet(_) => "bet",
        ActionLabel::Raise(_) => "raise",
        ActionLabel::AllIn => "allin",
    }
}

fn label_text(l: ActionLabel) -> String {
    match l {
        ActionLabel::Bet(x) => format!("bet to {x:.2}"),
        ActionLabel::Raise(x) => format!("raise to {x:.2}"),
        other => label_name(other).to_string(),
    }
}

fn walk(tree: &GameTree, line: &str) -> Result<u32, String> {
    let mut id = 0u32;
    for step in line.split(',').map(str::trim).filter(|s| !s.is_empty()) {
        let (want, pct) = match step.split_once(':') {
            Some((l, p)) => (l, Some(p.parse::<f64>().map_err(|e| format!("{step}: {e}"))?)),
            None => (step, None),
        };
        let NodeKind::Decision { player, actions } = &tree.node(id).kind else {
            return Err(format!("node {id} is not a decision node; cannot take {step}"));
        };
        let mut best: Option<(&Action, f64)> = None;
        for a in actions {
            if label_name(a.label) != want {
                continue;
            }
            let d = match (pct, action_percent(tree, id, *player, actions, a)) {
                (Some(p), Some(q)) => (p - q).abs(),
                _ => 0.0,
            };
            if best.map_or(true, |(_, bd)| d < bd) {
                best = Some((a, d));
            }
        }
        let (a, _) = best.ok_or_else(|| {
            format!(
                "node {id}: no action {step} among {}",
                actions.iter().map(|a| label_text(a.label)).collect::<Vec<_>>().join("|")
            )
        })?;
        id = a.child;
    }
    Ok(id)
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    if args.len() < 6 {
        eprintln!("usage: ev_table <config.toml> <threads> <f32|i16> <report_every> <out.json> [line ...]");
        std::process::exit(2);
    }
    let text = std::fs::read_to_string(&args[1]).expect("read config");
    let threads: usize = args[2].parse().expect("threads");
    let mode = match args[3].as_str() {
        "i16" => StorageMode::I16,
        _ => StorageMode::F32,
    };
    let report_every: u64 = args[4].parse().expect("report_every");
    let out_path = &args[5];
    let lines: Vec<String> = if args.len() > 6 { args[6..].to_vec() } else { vec![String::new()] };

    rayon::ThreadPoolBuilder::new().num_threads(threads).build_global().expect("rayon pool");

    let cfg = SolveConfig::from_toml_str(&text).expect("config");
    let game = NlheGame::new(&cfg).expect("game");
    let params = DcfrParams::from_config(&cfg);
    let mut solver = Solver::new_with_storage(game, mode);
    eprintln!(
        "tree nodes {} storage {:.1} MB",
        solver.game().tree().len(),
        solver.storage_bytes() as f64 / 1e6
    );

    let t0 = Instant::now();
    let mut done = 0u64;
    let mut last_pct = f32::INFINITY;
    let mut history: Vec<(u64, f32)> = Vec::new();
    while done < cfg.max_iterations {
        let chunk = report_every.min(cfg.max_iterations - done);
        solver.run(chunk, &params, chunk, |i, chips, pct| {
            last_pct = pct;
            history.push((i, pct));
            eprintln!("iter {i:6}  exploitability {chips:.6} chips  {pct:.4}% of pot  [{:.1}s]", t0.elapsed().as_secs_f64());
        });
        done += chunk;
        if (last_pct as f64) <= cfg.target_exploitability {
            break;
        }
    }
    let wall = t0.elapsed().as_secs_f64();
    let game = solver.game();
    let tree = game.tree();
    let parents = parents_of(tree);
    let profile = solver.average();

    let mut nodes_json: Vec<Value> = Vec::new();
    for line in &lines {
        let id = match walk(tree, line) {
            Ok(id) => id,
            Err(e) => {
                eprintln!("skip line {line:?}: {e}");
                continue;
            }
        };
        let n = tree.node(id);
        let NodeKind::Decision { player, actions } = &n.kind else {
            eprintln!("skip line {line:?}: not a decision node");
            continue;
        };
        let p = *player;
        let combos = game.live_combos(id, p);
        let k = combos.len();
        let sigma = solver.average_strategy(id);
        let my_reach = reach(game, &solver, &parents, id, p, false);
        let opp_reach = reach(game, &solver, &parents, id, 1 - p, true);
        let mass = game.compatible_mass(id, p, &opp_reach);
        let w: Vec<f32> = my_reach.iter().zip(&mass).map(|(r, m)| r * m).collect();

        let mut ev_node = vec![0.0f32; k];
        br::subtree_values(game, id, p, &profile, &opp_reach, false, &mut ev_node);
        for (v, m) in ev_node.iter_mut().zip(&mass) {
            *v = if *m > 0.0 { *v / *m } else { f32::NAN };
        }
        let mut ev_actions: Vec<Vec<f32>> = Vec::new();
        for a in actions {
            let mut vals = vec![0.0f32; k];
            br::subtree_values(game, a.child, p, &profile, &opp_reach, false, &mut vals);
            for (v, m) in vals.iter_mut().zip(&mass) {
                *v = if *m > 0.0 { *v / *m } else { f32::NAN };
            }
            ev_actions.push(vals);
        }
        let sigma_rows: Vec<Vec<f32>> = (0..actions.len()).map(|a| sigma[a * k..(a + 1) * k].to_vec()).collect();
        let nan_to_null = |v: &[f32]| -> Vec<Value> { v.iter().map(|x| if x.is_nan() { Value::Null } else { json!(x) }).collect() };
        nodes_json.push(json!({
            "line": line,
            "id": id,
            "player": p,
            "street": n.street,
            "board": cards::cards_to_string(game.board_at(id)),
            "pot": n.pot,
            "stacks": n.stacks,
            "actions": actions.iter().map(|a| json!({
                "label": label_name(a.label),
                "text": label_text(a.label),
                "pct": action_percent(tree, id, p, actions, a),
                "child": a.child,
            })).collect::<Vec<_>>(),
            "combos": combos.iter().map(|&(a, b)| format!("{}{}", cards::card_to_string(a), cards::card_to_string(b))).collect::<Vec<_>>(),
            "reach": my_reach,
            "w": w,
            "sigma": sigma_rows,
            "ev": ev_actions.iter().map(|v| nan_to_null(v)).collect::<Vec<_>>(),
            "evNode": nan_to_null(&ev_node),
        }));
    }

    let root_ev = game.root_combo_evs(0, &profile);
    let _ = root_ev;
    let out = json!({
        "meta": {
            "board": cfg.board,
            "starting_pot": cfg.starting_pot,
            "effective_stack": cfg.effective_stack,
            "iterations": solver.iterations(),
            "exploitability_pct_of_pot": last_pct,
            "wall_seconds": wall,
            "threads": threads,
            "storage": args[3],
            "tree_nodes": tree.len(),
            "history": history,
        },
        "nodes": nodes_json,
    });
    std::fs::write(out_path, serde_json::to_string(&out).expect("json")).expect("write");
    let _ = HashMap::<u32, usize>::new();
    eprintln!("wrote {out_path} ({} nodes) in {wall:.1}s", nodes_json.len());
}
