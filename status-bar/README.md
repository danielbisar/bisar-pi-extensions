# status-bar

## Goal

Replace pi's built-in footer with a **single custom one-line footer** that keeps the most useful information visible while degrading cleanly on narrow terminals.

This README describes the **current implementation**.

## Target footer layout

Default wide layout:

```text
cwd · branch · heading · context · breakdown · model · cost
```

Example:

```text
~/src/status-bar · main* ↑1 ↓2 · status-bar · [███░░░░] 31% 28k/300k · system 15k files 0 skills 16k tools 0 chat 1k · openai/gpt-5.4/medium · $0.12
```

Notes:
- `cwd` should be visually dimmer.
- `heading` should be visually highlighted.
- Use ` · ` between major sections.
- Inside sections, prefer compact plain formatting over extra punctuation.

## Footer behavior

The extension uses `ctx.ui.setFooter(...)` to replace pi's built-in footer entirely.

The footer can include these sections on one line:
1. current working directory
2. git branch / git state
3. README heading
4. context bar + usage numbers
5. optional category breakdown
6. provider / model / thinking effort
7. optional session cost

## Data sources

- Uses `tiktoken` for token estimation.
- Derives category usage from:
  - system instructions
  - context files / AGENTS / project context
  - skills
  - tool results
  - messages/chat
- Refreshes from live session / context events.
- Falls back gracefully when context data is incomplete.

## README heading behavior

Purpose: identify the repo/project better than the path alone, especially in containers and monorepos.

Current rules:
- If inside a git repo: search upward for `README.md` until the repo root.
- If **not** inside a git repo: only check the current cwd.
- Use the first Markdown H1 (`# Heading`).
- If no heading is found, omit the heading section.
- If heading is redundant with cwd/repo name, hide the heading and keep cwd.
- Redundant currently means the normalized heading either:
  - equals the cwd/repo basename, or
  - starts with the cwd/repo basename
- Long headings are shortened to the first clause before `-` or `:` when possible, then truncated further during responsive degradation.

## cwd behavior

- Uses a `~`-shortened path.
- Wide mode shows the full shortened path.
- Narrower modes shorten progressively to the last:
  - 3 segments
  - 2 segments
  - 1 segment
- `cwd` is rendered dimmer than the heading.

## Git branch behavior

- Show branch only when inside a git repo.
- If not in a git repo, omit branch entirely.
- Include cheap state markers when available.
- Branch format:

```text
main* ↑1 ↓2
```

Meaning:
- `*` dirty working tree
- `↑N` ahead by N
- `↓N` behind by N

Formatting rule:
- attach dirty marker directly to branch name
- ahead/behind are separate suffixes

## Context section

The context section is always the core telemetry item.

Default format:

```text
[bar] 31% 28k/300k
```

Current behavior:
- The bar is **segmented by category**.
- Used categories are colored; remaining space is dim.
- Explicit `free` counts are not shown.
- Shows percent used.
- Shows absolute `used/total` counts when space allows.
- Bar width is adaptive, currently roughly in the **10-17%** range depending on terminal width.
- On narrow terminals the footer degrades by hiding detail and then shrinking the bar.

### Context categories

Underlying categories remain:
- system instructions
- context files
- skills
- tool results
- messages/chat

### Before prompt split data exists

On a fresh session/reload, pi may not yet expose enough structured prompt data to split prompt tokens across system/files/skills.

In that case:
- still show the context section
- still show total usage and the bar
- show placeholder breakdown values for unknown prompt categories, e.g.:

```text
system ? files ? skills ?
```

## Breakdown section

The breakdown is optional and appears only when there is room.

Widest form:

```text
system 15k files 0 skills 16k tools 0 chat 1k
```

Current behavior:
- Labels are colored to match the bar segments.
- Numbers stay plain.
- Degrades by width as:
  1. full labels: `system files skills tools chat`
  2. shorter labels: `sys ctx skills tools msgs`
  3. one-letter labels: `S C K T M`
  4. hidden
- `free` is not shown in the breakdown.

## Model section

Default format:

```text
provider/model/effort
```

Example:

```text
openai-codex/gpt-5.4/medium
```

Current degradation:
1. `provider/model/effort`
2. `model/effort`
3. `model`

## Cost section

- Cost is optional and shown only when there is room.
- Cost format:

```text
$0.12
```

- Cost should represent **session cumulative cost**, not current turn cost.

## Responsive degradation rules

The footer uses semantic compact modes, not just raw truncation.

Current degradation order in the implementation:
1. hide cost
2. reduce model from `provider/model/effort` to `model/effort`
3. reduce model from `model/effort` to `model`
4. reduce breakdown from full labels to short labels to one-letter labels, then hide it
5. shorten cwd from full path to last 3 / 2 / 1 segments
6. hide branch
7. shorten/truncate heading, then hide it
8. reduce context detail from `bar + % + used/total` to `bar + %`
9. shrink bar width further

Notes:
- If heading is redundant with cwd/repo name, cwd wins and heading is hidden.
- If heading is not redundant, it can remain visible until later degradation steps.
- Branch is less important than the primary location/project identifiers.

## Separator and styling rules

- Use ` · ` between major sections.
- Avoid noisy punctuation inside sections.
- `cwd` dimmer.
- `heading` highlighted.
- Breakdown labels colored by category; numbers plain.

## Implementation notes

Key implementation pieces:
- token counting via `tiktoken`
- prompt-category estimation
- message/tool token counting
- context snapshot building
- segmented context bar rendering
- git metadata via `git status --porcelain=2 --branch`
- terminal-width-aware adaptive rendering
- custom footer via `ctx.ui.setFooter(...)`

Useful pi API notes:
- `ctx.ui.setFooter(...)` replaces the built-in footer entirely
- `footerData.onBranchChange()` is used to trigger rerenders on git branch changes

## Current non-goals

- Do not keep pi's built-in footer.
- Do not show free-context count explicitly.
- Do not search upward for README outside a git repo.
- Do not force the breakdown to always appear.

## Files

- `index.ts` — custom footer implementation
- `package.json` — local dependency for `tiktoken`
- `README.md` — current behavior / implementation notes
