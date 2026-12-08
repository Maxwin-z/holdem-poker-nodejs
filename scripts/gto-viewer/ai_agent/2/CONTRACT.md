# Tool contract `agent=2`

Frozen 2026-12-06 for the AI coach redesign (gto-trainer `docs/AI_COACH_DESIGN.md` v0.2 → v0.3).
This file, `tools.json`, `examples/*.json` and `prompts/coach-a.md` are the single source for every
implementer (proxy, App tool layer, App chat layer, eval). **Parameter shapes, status values, field names and
header semantics may not change without bumping the contract version.** Description texts in `tools.json` and
the prompt may change at any time (they are served by the proxy).

Owner of this directory: the coordinator. Implementers read it; they don't edit it.

---

## 1. Transport

### 1.1 Request (App → proxy `POST /api/ai/chat`)

Body: `{"messages": [...]}` only. With `X-Gto-Agent: 2` the proxy **drops** any client `system` message, `tools`,
`model`, `temperature`, `max_tokens`, `thinking` and injects its own (from `rollout.json` + prompt + `tools.json`).

Headers:

| Header | Value | Rule |
|---|---|---|
| `X-Gto-Agent` | `2` | Tool-contract version. Unknown version → 400 `{"code":"unknown_agent"}`. Missing → legacy behaviour (transition only, P5 removes it). |
| `X-Gto-Locale` | BCP-47 of the App UI: `en`, `zh-Hans`, `de`, `es`, `fr`, … | Proxy appends one line to the end of the system prompt: `App UI locale: <value>`. Missing/invalid (not `^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$`) → `en`. |
| `X-Gto-Turn` | UUID of the **question** (see §1.3) | Required with agent 2 → else 400 `{"code":"turn_required"}`. |
| `X-Gto-Conversation` | UUID of the conversation | Unchanged (archive only). |
| `X-Gto-Session` / Basic Auth | | Unchanged. |

Message shape accepted from the client (agent 2): `role` ∈ user / assistant / tool; keys `content`, `tool_calls`,
`tool_call_id`, `name`, **`reasoning_content`** (assistant only, string, ≤ 64 000 chars). Anything else is dropped.
Limits: ≤ 80 messages, body ≤ 256 KiB (unchanged). `MAX_TOOLS = 6` (applies to the legacy path; agent 2 tools
come from the server).

### 1.2 Upstream (proxy → DeepSeek)

From the chosen `rollout.json` variant, always explicit:

```json
{"model": "deepseek-flash", "thinking": {"type": "disabled"}, "max_tokens": 2000, "temperature": 0.4, "stream": false}
```

With `"thinking": "enabled"`: send `{"thinking": {"type": "enabled"}}`, plus `"reasoning_effort": "<value>"` if the
variant has one; send no `temperature` (ignored by thinking mode).

Measured 2026-12-06 (direct calls, one tool):
- `deepseek-flash` with no `thinking` → `reasoning_content: ""` present, 0 reasoning tokens. `thinking:disabled` → key absent.
- `deepseek-flash` `thinking:enabled` (+`reasoning_effort:low`) → non-empty `reasoning_content`, ~10 reasoning tokens.
- `deepseek-v4-pro` with no `thinking` → **thinking on by default** (49 reasoning tokens). `disabled` → off.
- Sending the tool result back **without** `reasoning_content` was accepted (200) in every mode. The App still
  stores and resends it verbatim (§1.4) — the docs say it's required in thinking mode with tools.
- `deepseek-chat` is redirected to `deepseek-flash` with thinking off.

### 1.3 Questions, turns and limits (D7)

- A **question** = one `X-Gto-Turn` UUID. The App creates a new one when the user sends a message (typed, a
  follow-up chip, or a "change" chip, §4.4) and when the user taps **Start** on a river offer.
- **Option taps reuse the turn** of the `need_info` they answer (the App stores the turn id on the question item).
- Proxy counting: the first call with an unseen `(atid, turn)` takes one question from the daily budget; later
  calls with the same turn take one of that turn's call budget. A turn id seen on a previous UTC day counts again.
- Limits (env, defaults): `GTO_AI_PRO_DAILY_QUESTIONS=40`, `GTO_AI_TURN_CALLS=6`, `GTO_AI_FREE_DAILY_QUESTIONS=0`.
- Errors:
  - daily questions used up (Pro) → **429** `{"ok":false,"code":"daily_questions","error":"…"}`
  - turn call budget used up → **429** `{"ok":false,"code":"turn_call_limit","error":"…"}`
  - free plan → **402** `{"ok":false,"code":"pro_required","reason":"upgrade","error":"…"}` (unchanged)
  - upstream failure refunds that call (and the question, if it was the turn's first call).
- Response header `X-Gto-AI-Left: <questions left today>`.
- The App's own loop cap per model run is **4** calls (`maxTurns`), so one question = at most 4 + 2 after
  option taps ≤ 6 in the normal case.

### 1.4 Response

Upstream body is returned as-is. The App decodes `choices[0].message` into `LLMMessage`, **keeping
`reasoning_content` and any other unknown keys verbatim** and sending them back unchanged in later requests
(the transcript is what the model saw).

### 1.5 `GET /api/ai/agent/<n>` (debug direct mode, eval)

Same auth as `/api/ai/chat` (no turn/quota). Optional `?variant=<prompt>`; otherwise the caller's bucket.

```json
{"ok": true, "agent": "2", "variant": "coach-a", "prompt_sha256": "…",
 "system": "<prompt text, without the locale line>", "tools": [ … tools.json … ],
 "params": {"model": "deepseek-flash", "thinking": "disabled", "max_tokens": 2000, "temperature": 0.4}}
```

Direct-mode clients (debug App, eval harness) append the locale line themselves, exactly as the proxy does.

### 1.6 `POST /api/ai/feedback` (D9)

Same auth. Body: `{"conversation": "<uuid>", "turn": "<uuid>", "rating": 1 | -1, "reason": "<≤500 chars, optional>"}`.
Upsert on `(atid, conversation, turn)` (the last tap wins; `rating: 0` deletes). → `{"ok": true}`. Not counted.

---

## 2. Tool arguments → App `Spot`

The App extends `Spot` with optional `heroRole`, `boardIsExample`, `assumed`, `spr` (old saves still decode).
`spr` (postflop only) is the flop stack-to-pot ratio the user stated (or behind ÷ pot when they gave the flop pot and the stack left behind; `depth_bb` is only the stack before the hand); the library only has 100bb at its natural SPR,
so a spot with `spr` (or with `depth_bb` more than 15bb from 100) is never looked up in the library: it goes to the
on-device solve (§3.8 `solve_offer`) or comes back `unsupported` / `depth`.
`assumed` may name table, seat, depth, role, pot-type and preflop-line defaults. `board` (unless
`board_is_example` is true), `hero_hand` and `postflop_line` must come from the user: a lookup that lists any of
them in `assumed` returns `error` / `bad_arguments` naming the fields, is not drawn, and does not change the
conversation's spot.
Decoding is lenient (as `AITools.decodePatch` today: `"6-max"`, `"3-bet"`, `"true"` strings, `open/3bet/4bet` act
names → `raise`, `9max` → `8max`, `postflop_line` also accepted as `actions`).

**Precedence when fields disagree: `preflop_line` (with named seats) > `hero_role` > `pot_type` / `hero_in_position`.**

| `hero_role` | → `potType` | → `heroAggressor` |
|---|---|---|
| opener | srp | true |
| caller | srp | false |
| 3bettor | 3bet | true |
| 3bet_caller | 3bet | false |
| 4bettor | 4bet | true |
| 4bet_caller | 4bet | false |

A losing field is ignored and reported once in `assumptions` as `{"kind": "conflict", "field": "pot_type",
"used": "3bet", "ignored": "srp"}`. In `preflop_lookup`, `hero_role` and `hero_in_position` are ignored (the line
and seats decide); they are still echoed in `resolved`.

Every call is a **complete** spot: the executor starts from an empty `Spot` (no patching). The App keeps the last
decoded spot only for option taps and change chips.

### 2.1 `need_info` defaults (`context_default`)

| Missing | Context | `context_default` |
|---|---|---|
| `hero_role` (SRP) | `hero_in_position=false` | `caller` (the BB defending vs an in-position opener is the most common SRP) |
| `hero_role` (SRP) | `hero_in_position=true` or unknown | `opener` |
| `hero_role` (3bet) | any | `3bet_caller` (hero opened and called a 3-bet; same as today's default) |
| `hero_role` (4bet) | any | `4bettor` |
| `hero_in_position` | `hero_role` caller | `false` |
| `hero_in_position` | `hero_role` opener | `true` |
| `hero_in_position` | other / unknown | `false` (today's default) |
| `table` | — | `6max` |
| `pot_type` | — | `srp` |
| `postflop_line` | flop, hero OOP | `[]`; hero IP → `["check"]`; later streets → all checks to hero |

The App marks the option equal to `context_default` as the preselected default button.

---

## 3. Result JSON v2 (tool message content)

Rules for every status:
- **Language-neutral.** Keys, action names and codes are English canonical forms. No `String(localized:)` and no
  Chinese in the JSON. Human labels are drawn by the App on the card in the UI language.
- Percentages are strings with `%` (no decimals unless < 10%: one decimal). EVs are numbers in bb, 2 decimals.
- `card` says what the user sees so the model doesn't read it back.
- Top-level keys are sorted (`JSONSerialization .sortedKeys`) so snapshots are stable.

### 3.1 Canonical action names

| Source | Name |
|---|---|
| fold / check / call | `fold`, `check`, `call` |
| postflop bet | `bet 33%` (pct of pot, integer) |
| postflop raise | `raise 2.5x` (multiple of the bet, trim `.0`) |
| all-in | `allin` |
| preflop raise | `raise 2.5bb` (raise **to**, bb, trim `.0`) |
| preflop limp | `limp` |

### 3.2 Common blocks

```json
"card": {"drawn": true, "kind": "preflop|postflop|chart|equity|river_offer|solve_offer|question|not_in_library|blocked|error",
         "shows": ["range_strategy", "hand_strategy", "hands", "chart", "pages", "equity", "options"],
         "note": "The user sees these numbers on the card; don't read them out."}

"provenance": {"kind": "<see table>", "trust": "solver|reference|exact",
               "source": "<short English name>", "borrowed_from": "…", "differs": "…", "note": "…"}

"resolved": { <spot as the resolver understood it, same keys as tools.json `spot`, incl. derived values> }

"assumptions": [{"kind": "default|example_board|mapped_seat|offsuit_assumed|conflict|size_snapped|no_villain|unknown_hand_weight",
                 "field": "…", "text": "<short English>"}]
```

`provenance.kind`:

| kind | trust | When |
|---|---|---|
| `preflop_chart_8max` | reference | 6-max / 8-max preflop. `note`: "consensus of two public charts, not a solver output". 6-max adds `mapped`: "6-max UTG read as 8-max LJ". |
| `preflop_hu_solved` | solver | Heads-up preflop from the app's own solved chart (`learn-preflop.json`). **No EV is ever given** (the chart's EVs are not consistent with its strategy). Hands whose reach `r` < 0.001 are not reported (placeholder strategies). |
| `library_exact` | solver | Postflop library, seats match the tree. |
| `library_approx` | reference | Postflop library, same roles, different seats. `borrowed_from`: e.g. "6-max SB open vs BB call (S1P)", `differs`. |
| `reference_alternative` | reference | Result of `use_alternative`. `borrowed_from`, `differs` copied from the alternative. Card label "Reference · different spot". |
| `river_solved` | solver | River solved on the phone from exact library ranges. |
| `river_solved_approx` | reference | River solved on the phone, start ranges from a borrowed tree. |
| `local_solved` | solver | Not in the library; solved on the phone **from the flop** after a `solve_offer`. `ranges`: the 8-max 100bb reference chart's line between the two seats; `menu`: a reduced bet menu; `stacks` when the stack depth / SPR differs from the chart's; `exploitability_pct_pot`; `note` when it stopped at the time limit. |
| `computed` | exact | `equity` tool, facts. |

### 3.3 `status: "result"`

`kind` ∈ `preflop`, `postflop`, `chart`, `equity`.

```json
{
  "status": "result", "kind": "postflop",
  "card": {...}, "provenance": {...}, "resolved": {...}, "assumptions": [...],
  "node": {"street": "flop|turn|river|preflop", "to_act": "hero|villain",
           "situation": "open|vs_open|vs_3bet|vs_4bet|vs_5bet|vs_limp",           // preflop only
           "line": "UTG raise 2.5bb, CO raise 9bb",                                // preflop only, canonical
           "pot_bb": 6.0, "spr": 16.2, "actions": ["check", "bet 33%", "bet 75%"],
           "ev": "available|not_at_this_node|not_in_source"},
  "range": {"strategy": {"check": "0%", "bet 33%": "43%", "bet 75%": "57%"},
            "share_of_all_hands": "16.5%",                                         // preflop, when meaningful
            "combos": 512},                                                        // postflop actor combos
  "hand": { <hand detail, §3.4> },                                                 // when spot.hero_hand given
  "hands": {"A3s": { <hand detail> }, "A8s": {...}},                               // when `hands` given
  "hands_by_action": {"bet 75%": ["AA", "KK", "…"], "mixed": ["A3s (bet 33% 25% / bet 75% 75%)"]},  // charts
  "pages": [ {"label": "vs BB 3-bet", "range": {...}, "hands_by_action": {...}, "summary": "…"} ], // compare / multi-page charts
  "compare": {"action": "call", "widest": "…", "narrowest": "…", "share_of_range_wide_to_narrow": [...],
              "hands_that_change_most": [...]},                                    // >1 page; models compare ONLY with this
  "range_equity": {"definition": "hero range vs villain range at this node, all-in to showdown", "avg": "54%",
                   "by_action": {"check": "48%", "bet 75%": "61%"}},                // when computed
  "alternatives": [],
  "notes": [{"kind": "size_snapped", "text": "bet 50% not in the tree; used 33%"}]
}
```

When `spot.hero_hand` is given but `node.to_act` is `villain`, `notes` carries `{"kind": "villain_to_act", …}` saying the
strategy is the opponent's and the line probably stops before hero's decision.

`kind: "chart"` uses the same block (`range`, `hands_by_action`, `pages`, `compare`, optional `hand`, `hands`);
`card.shows` contains `chart` (and `pages` when > 1 page).

### 3.4 Hand detail (`hand`, `hands[x]`)

```json
{
  "input": "A3s", "class": "A3s", "combo": null,                       // combo set when exact cards were given
  "reach": "100%",                                                     // share of the class's live combos reaching this node
  "strategy": {"bet 33%": "25%", "bet 75%": "75%"},
  "ev_bb": {"check": 1.10, "bet 33%": 1.21, "bet 75%": 1.23},          // only when node.ev == "available"
  "ev_gap_bb": 0.02,                                                   // best EV − second-best EV; only with ev_bb
  "near_indifferent": true,                                            // only with ev_bb: gap < max(0.05bb, 1% of pot)
  "facts": ["ace_high", "backdoor_straight_draw", "backdoor_flush_draw", "blocks_ace"],
  "groups": [                                                          // only when the class's live combos differ in facts
    {"combos": ["Ah3h"], "weight_share": "25%", "facts": [...], "strategy": {...}, "ev_bb": {...}}
  ],
  "rank_in_range": "41%",                                              // stronger than 41% of own reaching range (postflop)
  "made_vs_villain_now": {"ahead": "35%", "behind": "60%"},            // showdown right now, not equity (postflop)
  "equity": "38%",                                                     // vs villain range, when computed
  "opp_response": {"bet 33%": {"fold": "38%", "call": "55%", "raise 3x": "7%"},
                   "bet 75%": {"fold": "51%", "call": "43%", "raise 3x": "6%"}},   // villain's reply to each hero bet (library)
  "note": "class_average|not_reaching|villain_to_act"                  // optional, see below
}
```

`note`: `class_average` = exact combo asked but only the class average is available (don't present it as the
combo's own strategy); `not_reaching` = the hand doesn't reach this node in the library line (strategy omitted);
`villain_to_act` = the opponent acts at this node (hand detail has facts only).

Preflop hand detail: `reach`, `strategy`, `facts` (class descriptors). Never `ev_bb` (8-max chart has none; HU
EVs are inconsistent).

### 3.5 Facts vocabulary (closed)

Postflop (from exact cards; for a class, the facts shared by all its live combos, plus `groups` if they differ):

| Made | Draws | Blockers / other |
|---|---|---|
| `straight_flush`, `quads`, `full_house`, `flush`, `straight`, `set`, `trips`, `two_pair`, `overpair`, `top_pair:kicker=<rank>`, `second_pair`, `low_pair`, `underpair`, `board_pair_only` (hero's cards don't play) | `nut_flush_draw`, `flush_draw`, `backdoor_flush_draw`, `open_ended_straight_draw` (or double gutshot), `gutshot`, `backdoor_straight_draw` | `two_overcards`, `one_overcard`, `ace_high`, `no_overcards`, `blocks_ace` (holds an ace not on board), `blocks_nut_flush:<suit>` (holds the highest missing card of a suit with ≥3 on board), `blocks_nut_flush_draw:<suit>` (same, suit with exactly 2 on board, flop/turn), `blocks_board_rank:<rank>` (holds a rank on the board) |

Preflop class descriptors: `pair`, `suited`, `offsuit`, `connector`, `one_gapper`, `two_gapper`, `broadway`,
`wheel_ace` (A2–A5), `ace_x`.

Draws are omitted on the river. Ranks are `A K Q J T 9 … 2`, suits `s h d c`.

### 3.6 `status: "need_info"`

```json
{"status": "need_info", "card": {"drawn": true, "kind": "question", "shows": ["options"],
                                  "note": "The app shows the first question with buttons; don't list the options."},
 "resolved": { <partial spot> },
 "missing": [{"field": "hero_role", "why": "who opened decides which tree is used",
              "context_default": "caller", "options": [{"value": "caller"}, {"value": "opener"}],
              "note": "optional English detail, e.g. 'could not parse board XYZ'"}]}
```

`field` uses `tools.json` spot keys (`table`, `pot_type`, `hero_role`, `hero_in_position`, `postflop_line`,
`hero_position`, `villain_position`, `board`, `hero_hand`, `preflop_line`). `options[].value` is the value that
would be written into that spot field (arrays for `postflop_line` / `preflop_line`); `[]` options = free text.

### 3.7 `status: "unsupported"`

```json
{"status": "unsupported", "reason_code": "not_in_library", "reason": "<short English>",
 "card": {"drawn": true, "kind": "not_in_library", "shows": []},
 "resolved": {...},
 "alternatives": [{"id": "S1H", "what": "heads-up single-raised pot: button opens, big blind calls",
                   "differs": "heads-up ranges; both players' ranges are much wider than 6-max", "trust": "reference"}]}
```

`reason_code` ∈ `multiway`, `depth`, `not_in_library`, `line_not_in_chart`, `five_bet_plus`, `limped_pot`,
`hand_over`, `position_conflict`, `seat_unknown`, `scenario_unavailable`.

**Alternatives (D3, this phase):** only one is ever offered — `S1H` — and only when the spot is a 6-max or
8-max **single-raised pot whose opener is in position** (the library has only opener-OOP S1P). `use_alternative:
"S1H"` with that spot looks it up in S1H keeping hero's role (caller → BB/OOP, opener → SB/IP), returns
`status: result` with `provenance.kind: "reference_alternative"`. `use_alternative` with any other id or spot →
`unsupported` `reason_code: "scenario_unavailable"`.

### 3.8 `river_offer`, `blocked`, `error`

```json
{"status": "river_offer", "card": {"drawn": true, "kind": "river_offer", "shows": ["start_button"],
  "note": "The river is solved on the phone after the user taps Start (tens of seconds)."},
 "resolved": {...}, "provenance": {...}, "pot_bb": 18.5, "combos": {"oop": 210, "ip": 180},
 "river_menu": ["bet 75%", "bet 150%", "raise 2.5x", "allin"]}

{"status": "solve_offer", "why": "not_in_library|depth|spr",
 "card": {"drawn": true, "kind": "solve_offer", "shows": ["start_button"],
  "note": "Not in the solver library. The app solves this spot on the phone from the flop after the user taps Start (about 5 s)."},
 "resolved": {...}, "provenance": {"kind": "local_solved", ...}, "pot_bb": 24.5, "eff_bb": 24.5, "spr": 1,
 "combos": {"oop": 230, "ip": 225}, "bet_menu": {"flop": ["bet 33%", "bet 66%"], "turn": [...], "river": [...],
 "raise": "raise 2.5x", "allin": true}, "estimate_seconds": 5, "assumptions": [...]}

{"status": "blocked", "reason_code": "daily_spots|pro_required",
 "card": {"drawn": true, "kind": "blocked", "shows": ["upgrade_button"]}}

{"status": "error", "reason_code": "network|server|no_chart|internal|bad_arguments", "message": "<short English>"}
```

Unknown tool name → `error` / `bad_arguments`.

**`solve_offer`** (postflop only, deterministic): the spot is not in the library (`not_in_library`), or its stacks
are not the library's (`depth`, `spr`), **and** the 8-max reference chart has a two-player line for these seats,
pot type and roles, **and** the solve budget says the full flop tree fits the phone's time limit (standard menu,
else the reduced one; the user's setting, default 60 s). The phone always solves from the flop and walks
`postflop_line` and the later board cards to the asked node. When the seats are not given: if every candidate line
fits, `need_info` asks for the seat; if only some fit, the result stays `unsupported` and `reason` lists the seat
pairs that could be solved. When nothing fits, the result is the usual `unsupported` (with the same alternatives)
and `reason` says why the phone can't solve it either (too big for the time limit / no chart line / all-in
preflop at this depth / no heads-up chart). After Start, the result arrives as `[App] solved_on_phone` + a
`status: result` with `provenance.kind: "local_solved"`.

### 3.9 Free quota

Unchanged: a postflop library spot = scenario + canonical flop. Hand details (`hands`), charts, `range_equity`,
`opp_response` and `equity` with `last_node:*` at the same node never cost another spot. `blocked` comes from the
server's 402.

---

## 4. App-side conventions

### 4.1 `[App]` messages (user role, language-neutral)

The App writes these; the model is told they are not typed by the user. Exact formats:

```
[App] options_resolved {"answers":[{"field":"hero_role","value":"caller"}]}
<result JSON v2>
```

```
[App] river_solved
<result JSON v2>
```

```
[App] changed {"field":"table","from":"6max","to":"hu"}
<result JSON v2>
```

When the user types instead of finishing the buttons, the typed text is sent with the answers so far prefixed:

```
[App] options_partial {"answers":[{"field":"table","value":"hu"}]}
<user's text>
```

When the model has used the App's tool rounds for this question (4) and its last reply was still tool calls, the App
sends one more call with this message appended, executes no tool calls from that reply, and keeps only its text
(no text → an error bubble, and the message is taken back out of history):

```
[App] tool_limit {"note":"No more tool calls this turn. Answer now from the results above; say what you could not look up."}
```

`[App] solved_on_phone` works like `river_solved` for a `solve_offer` (the result JSON follows on the next line).

The App draws the card for an `options_resolved` / `river_solved` / `solved_on_phone` / `changed` result **before** the model call.

### 4.2 D1 — "Coach's take" bubble label (deterministic)

For each model run started by a user action (send, option completion, Start, change chip), let *E* be the chat
items appended since that action. The final assistant text bubble of the run is labelled
**Coach's take · not from data** iff all hold:
1. its text (after removing the `>>` line) is non-empty and longer than 40 characters, and
2. *E* contains no result card (preflop / postflop / chart / equity — including `reference_alternative` and
   river results), and
3. no tool call in this run returned `need_info`, `river_offer`, `solve_offer`, `blocked` or `error`, and *E* contains no
   question / river offer / blocked / error item. An `error` whose `reason_code` is `bad_arguments` (the model's
   own malformed call; not drawn) does not count.

### 4.3 History window (cache-friendly)

Send the whole history while it has ≤ 60 messages. When it exceeds 60, cut it once to the last ≤ 30 messages
starting at a `user` message, and keep that start until the history exceeds 60 again (store the cut index in the
conversation). Never start on a `tool` message.

### 4.4 Change chips

Each field in `resolved.assumed` (and `board` when `board_is_example`) gets a chip on the card. Tapping it shows
the field's options (same as `need_info`), the App re-runs the lookup locally with the changed field, draws the new
card and sends `[App] changed …` with a **new** turn id.

---

## 5. Number check (`ai_numcheck.py`, one implementation)

`scripts/gto-viewer/ai_numcheck.py`, stdlib only, used by the proxy archive (column `ungrounded_numbers`) and by
the eval scripts (import it; don't copy it).

```python
ungrounded(reply: str, sources: list[str]) -> list[str]
```

- `reply`: the assistant text. `sources`: every `tool` message content, `user` message content (incl. `[App]`)
  in the request, plus the system prompt (so numbers the prompt itself teaches don't count).
- Checked tokens: percentages (`55%`, `55.5%`, `５５％`), bb amounts (`1.2bb`, `1.2 bb`, `6 个大盲`), combo counts
  (`12 combos`, `12 个组合`), and bare decimals (`1.23`).
- Ignored: hand names (`A3s`, `72o`, `TT`), cards/boards, seats (`UTG+1`), `3-bet`/`4-bet`/`5-bet`, `6-max`,
  `6 人桌`, `8max`, `100bb`, `2.5x`-style raise multiples, list numbering, years.
- Source numbers are split into percentages (written with `%`) and the rest. A percentage token is grounded by
  percentages: `p`, `p + q`, `|p − q|`, `100 − p`, pot odds `b / (100 + 2b)` and MDF `100 / (100 + b)` (×100)
  for each `b`, and `a × 100` for other source numbers in (0, 1]. Any other token is grounded by the other
  numbers: `a`, `a + b`, `|a − b|`, and `p ÷ 100`. Fake numbers are scrubbed from the sources the same way.
  Tolerance: ±1 in the last shown digit (±1 percentage point for integer percents).
- Returns the ungrounded tokens as written, in order, deduplicated.
