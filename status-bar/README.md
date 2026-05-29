# status-bar

## Features

- Displays the first Markdown H1 line from a `README.md` in the footer so you can identify the current repository, especially inside Docker containers.
- Adds a compact context usage bar that targets about 25% of terminal width.
- Splits used context into these categories:
  - system instructions
  - AGENTS/context files
  - skills
  - tool results
  - messages
- Shows free space as remaining tokens in the active model context window.
- Uses `tiktoken` for token estimation instead of rough character counts.
- Shows `?` for `system/context/skills` until the first prompt after reload, when pi exposes the structured prompt inputs needed for those category splits.
- Rebuilds the bar from live prompt/session data and refreshes it on:
  - session start
  - before agent start
  - context rebuilds
  - message end
  - turn end
  - agent end
  - model change
- Uses normal footer status lines instead of replacing pi's built-in footer.
- Preserves the existing footer/status bar behavior and adds another status line.
- Shows the README heading as its own status line before the context bar line.
- Includes a compact legend after the bar when space allows.
- Falls back gracefully when context data is not available yet.

## Rendering notes

- The bar uses colored block segments for used categories and a dim free-space remainder.
- The bar/legend line is truncated to terminal width.
- The bar line does not repeat model or context totals already shown by pi's built-in footer.

## Legend

The legend shows approximate token counts by category:

- `S` — system instructions
- `C` — AGENTS/context files
- `K` — skills
- `T` — tool results
- `M` — messages/conversation
- `F` — free space remaining in the model context window

- The bar width scales with terminal width, with a small minimum width on narrow terminals.

## Files

- `index.ts` — extension entry point
- `package.json` — local dependency for `tiktoken`
- `README.md` — feature documentation
