import { access, readFile } from "node:fs/promises";
import { constants } from "node:fs";
import { join } from "node:path";
import { formatSkillsForPrompt, type ExtensionAPI, type ExtensionContext, type BuildSystemPromptOptions } from "@earendil-works/pi-coding-agent";
import type { Message, ToolCall } from "@earendil-works/pi-ai";
import { truncateToWidth } from "@earendil-works/pi-tui";
import { encoding_for_model, get_encoding, type Tiktoken } from "tiktoken";

type CategoryKey = "systemInstructions" | "contextFiles" | "skills" | "toolResults" | "messages";

type SegmentSpec = {
  key: CategoryKey;
  shortLabel: string;
  color: "accent" | "warning" | "success" | "error" | "text";
};

type CategoryCounts = Record<CategoryKey, number>;

type PromptSegments = CategoryCounts & {
  systemPromptTotal: number;
};

type Snapshot = CategoryCounts & {
  totalUsed: number;
  freeTokens: number | null;
  contextWindow: number | null;
  percentUsed: number | null;
  updatedAt: number;
  source: "session" | "context" | "before_agent_start";
};

const README_STATUS_KEY = "status-bar-00-readme";
const CONTEXT_STATUS_KEY = "status-bar-01-context";
const SEGMENTS: SegmentSpec[] = [
  { key: "systemInstructions", shortLabel: "S", color: "accent" },
  { key: "contextFiles", shortLabel: "C", color: "warning" },
  { key: "skills", shortLabel: "K", color: "success" },
  { key: "toolResults", shortLabel: "T", color: "error" },
  { key: "messages", shortLabel: "M", color: "text" },
];

class TokenCounter {
  private encoders = new Map<string, Tiktoken>();
  private cache = new Map<string, number>();

  count(text: string, modelId?: string): number {
    if (!text) return 0;
    const key = `${this.getEncodingName(modelId)}\u0000${text}`;
    const cached = this.cache.get(key);
    if (cached !== undefined) return cached;
    const encoder = this.getEncoder(modelId);
    const count = encoder.encode(text).length;
    this.cache.set(key, count);
    return count;
  }

  free(): void {
    for (const encoder of this.encoders.values()) {
      encoder.free();
    }
    this.encoders.clear();
    this.cache.clear();
  }

  private getEncoder(modelId?: string): Tiktoken {
    const name = this.getEncodingName(modelId);
    let encoder = this.encoders.get(name);
    if (!encoder) {
      encoder = get_encoding(name);
      this.encoders.set(name, encoder);
    }
    return encoder;
  }

  private getEncodingName(modelId?: string): string {
    if (modelId) {
      try {
        return encoding_for_model(modelId as never).name;
      } catch {
        const normalized = modelId.toLowerCase();
        if (normalized.includes("gpt-5") || normalized.includes("gpt-4.1") || normalized.includes("gpt-4o") || normalized.startsWith("o1") || normalized.startsWith("o3") || normalized.startsWith("o4")) {
          return "o200k_base";
        }
      }
    }
    return "o200k_base";
  }
}

async function getReadmeHeading(cwd: string): Promise<string | undefined> {
  const readmePath = join(cwd, "README.md");

  try {
    await access(readmePath, constants.F_OK);
  } catch {
    return undefined;
  }

  const content = await readFile(readmePath, "utf8");
  const match = content.match(/^#\s+(.+)$/m);
  return match?.[1]?.trim() || undefined;
}

function formatContextFilesSection(contextFiles: BuildSystemPromptOptions["contextFiles"]): string {
  if (!contextFiles?.length) return "";
  let section = "\n\n<project_context>\n\n";
  section += "Project-specific instructions and guidelines:\n\n";
  for (const { path, content } of contextFiles) {
    section += `<project_instructions path=\"${path}\">\n${content}\n</project_instructions>\n\n`;
  }
  section += "</project_context>\n";
  return section;
}

function getPromptSegments(systemPrompt: string, options: BuildSystemPromptOptions, counter: TokenCounter, modelId?: string): PromptSegments {
  const contextFilesSection = formatContextFilesSection(options.contextFiles);
  const skillsSection = options.skills?.length ? formatSkillsForPrompt(options.skills) : "";
  const systemPromptTotal = counter.count(systemPrompt, modelId);
  const contextFiles = counter.count(contextFilesSection, modelId);
  const skills = counter.count(skillsSection, modelId);
  const systemInstructions = Math.max(0, systemPromptTotal - contextFiles - skills);

  return {
    systemInstructions,
    contextFiles,
    skills,
    toolResults: 0,
    messages: 0,
    systemPromptTotal,
  };
}

function countMessageContent(message: Message, counter: TokenCounter, modelId?: string): number {
  if (message.role === "user") {
    return countUnknownContent(message.content, counter, modelId);
  }
  if (message.role === "toolResult") {
    return countUnknownContent(message.content, counter, modelId);
  }

  let total = 0;
  for (const item of message.content) {
    if (item.type === "text") {
      total += counter.count(item.text, modelId);
    } else if (item.type === "toolCall") {
      total += countToolCall(item, counter, modelId);
    }
  }
  return total;
}

function countUnknownContent(content: unknown, counter: TokenCounter, modelId?: string): number {
  if (typeof content === "string") {
    return counter.count(content, modelId);
  }
  if (!Array.isArray(content)) {
    return 0;
  }

  let total = 0;
  for (const item of content) {
    if (!item || typeof item !== "object") continue;
    const typed = item as Record<string, unknown>;
    if (typed.type === "text" && typeof typed.text === "string") {
      total += counter.count(typed.text, modelId);
    } else if (typed.type === "image") {
      total += 12;
    }
  }
  return total;
}

function countToolCall(toolCall: ToolCall, counter: TokenCounter, modelId?: string): number {
  return counter.count(`${toolCall.name}\n${JSON.stringify(toolCall.arguments)}`, modelId);
}

function countMessages(messages: Message[], counter: TokenCounter, modelId?: string): Pick<CategoryCounts, "toolResults" | "messages"> {
  let toolResults = 0;
  let regularMessages = 0;

  for (const message of messages) {
    const count = countMessageContent(message, counter, modelId);
    if (message.role === "toolResult") {
      toolResults += count;
    } else {
      regularMessages += count;
    }
  }

  return { toolResults, messages: regularMessages };
}

function buildSnapshot(promptSegments: PromptSegments | undefined, messageCounts: Pick<CategoryCounts, "toolResults" | "messages">, ctx: ExtensionContext, source: Snapshot["source"]): Snapshot {
  const usage = ctx.getContextUsage();
  const contextWindow = usage?.contextWindow ?? (((ctx.model as { contextWindow?: number } | undefined)?.contextWindow) ?? null);

  const raw: Snapshot = {
    systemInstructions: promptSegments?.systemInstructions ?? 0,
    contextFiles: promptSegments?.contextFiles ?? 0,
    skills: promptSegments?.skills ?? 0,
    toolResults: messageCounts.toolResults,
    messages: messageCounts.messages,
    totalUsed: 0,
    freeTokens: null,
    contextWindow,
    percentUsed: null,
    updatedAt: Date.now(),
    source,
  };

  const rawTotal = SEGMENTS.reduce((sum, segment) => sum + raw[segment.key], 0);
  const usageTokens = usage?.tokens;
  const finalTotal = usageTokens && usageTokens > 0 ? usageTokens : rawTotal;

  if (usageTokens && usageTokens > 0 && rawTotal > 0) {
    let assigned = 0;
    for (let i = 0; i < SEGMENTS.length; i++) {
      const key = SEGMENTS[i]!.key;
      if (i === SEGMENTS.length - 1) {
        raw[key] = Math.max(0, usageTokens - assigned);
      } else {
        raw[key] = Math.max(0, Math.round((raw[key] / rawTotal) * usageTokens));
        assigned += raw[key];
      }
    }
  }

  raw.totalUsed = finalTotal;
  raw.freeTokens = contextWindow ? Math.max(0, contextWindow - finalTotal) : null;
  raw.percentUsed = contextWindow ? Math.min(100, (finalTotal / contextWindow) * 100) : null;
  return raw;
}

function countBranchMessages(ctx: ExtensionContext, counter: TokenCounter, modelId?: string): Pick<CategoryCounts, "toolResults" | "messages"> {
  const branch = ctx.sessionManager.getBranch();
  const messages: Message[] = [];
  for (const entry of branch) {
    if (entry.type === "message") {
      messages.push(entry.message as Message);
    }
  }
  return countMessages(messages, counter, modelId);
}

function formatCompactTokens(tokens: number | null): string {
  if (tokens === null) return "?";
  if (tokens < 1000) return `${tokens}`;
  if (tokens < 10000) return `${(tokens / 1000).toFixed(1)}k`;
  return `${Math.round(tokens / 1000)}k`;
}

function colorize(theme: ExtensionContext["ui"]["theme"], color: SegmentSpec["color"], text: string): string {
  return theme.fg(color, text);
}

function renderBar(snapshot: Snapshot, width: number, theme: ExtensionContext["ui"]["theme"]): string {
  if (width <= 0) return "";
  if (!snapshot.contextWindow || snapshot.contextWindow <= 0) {
    return theme.fg("dim", "░".repeat(width));
  }

  const cells = Array.from({ length: width }, () => theme.fg("dim", "░"));
  let usedCells = Math.min(width, Math.round((snapshot.totalUsed / snapshot.contextWindow) * width));
  let cursor = 0;
  const usedTokens = Math.max(1, snapshot.totalUsed || 1);

  for (const segment of SEGMENTS) {
    if (cursor >= usedCells) break;
    const proportion = snapshot[segment.key] / usedTokens;
    const segmentCells = Math.max(0, Math.round(proportion * usedCells));
    const end = Math.min(usedCells, cursor + segmentCells);
    while (cursor < end) {
      cells[cursor] = colorize(theme, segment.color, "█");
      cursor++;
    }
  }

  while (cursor < usedCells) {
    cells[cursor] = colorize(theme, SEGMENTS[SEGMENTS.length - 1]!.color, "█");
    cursor++;
  }

  return cells.join("");
}

function renderLegend(snapshot: Snapshot, theme: ExtensionContext["ui"]["theme"], hasPromptSegments: boolean): string {
  const promptKeys = new Set<CategoryKey>(["systemInstructions", "contextFiles", "skills"]);
  const parts = SEGMENTS.map((segment) => {
    const value = !hasPromptSegments && promptKeys.has(segment.key)
      ? "?"
      : formatCompactTokens(snapshot[segment.key]);
    return colorize(theme, segment.color, `${segment.shortLabel}${value}`);
  });
  parts.push(theme.fg("dim", `F${formatCompactTokens(snapshot.freeTokens)}`));
  return parts.join(theme.fg("dim", " "));
}

function getTerminalWidth(): number {
  return process.stdout.columns && process.stdout.columns > 0 ? process.stdout.columns : 80;
}

function renderStatusLine(
  theme: ExtensionContext["ui"]["theme"],
  snapshot: Snapshot | undefined,
  hasPromptSegments: boolean,
): string {
  const width = getTerminalWidth();
  const barWidth = Math.max(8, Math.floor(width * 0.25));
  const bar = snapshot ? renderBar(snapshot, barWidth, theme) : theme.fg("dim", "░".repeat(barWidth));
  const legend = snapshot ? renderLegend(snapshot, theme, hasPromptSegments) : theme.fg("dim", "context pending");
  return truncateToWidth([bar, legend].join(theme.fg("dim", " ")), width);
}

export default function (pi: ExtensionAPI) {
  const counter = new TokenCounter();
  let latestSnapshot: Snapshot | undefined;
  let latestPromptSegments: PromptSegments | undefined;
  let latestModelId: string | undefined;

  const pushContextStatus = (ctx: ExtensionContext) => {
    ctx.ui.setStatus(CONTEXT_STATUS_KEY, renderStatusLine(ctx.ui.theme, latestSnapshot, Boolean(latestPromptSegments)));
  };

  const refreshReadmeStatus = async (ctx: ExtensionContext) => {
    const heading = await getReadmeHeading(ctx.cwd);
    ctx.ui.setStatus(README_STATUS_KEY, heading ? ctx.ui.theme.fg("accent", heading) : undefined);
  };

  const updateFromSession = (ctx: ExtensionContext) => {
    latestModelId = ctx.model?.id;
    const messageCounts = countBranchMessages(ctx, counter, latestModelId);
    latestSnapshot = buildSnapshot(latestPromptSegments, messageCounts, ctx, "session");
    pushContextStatus(ctx);
  };

  pi.on("session_start", async (_event, ctx) => {
    latestPromptSegments = undefined;
    await refreshReadmeStatus(ctx);
    updateFromSession(ctx);
  });

  pi.on("before_agent_start", async (event, ctx) => {
    latestModelId = ctx.model?.id;
    latestPromptSegments = getPromptSegments(event.systemPrompt, event.systemPromptOptions, counter, latestModelId);
    latestSnapshot = buildSnapshot(latestPromptSegments, countBranchMessages(ctx, counter, latestModelId), ctx, "before_agent_start");
    pushContextStatus(ctx);
  });

  pi.on("context", async (event, ctx) => {
    latestModelId = ctx.model?.id;
    latestSnapshot = buildSnapshot(latestPromptSegments, countMessages(event.messages as Message[], counter, latestModelId), ctx, "context");
    pushContextStatus(ctx);
  });

  pi.on("message_end", async (_event, ctx) => {
    updateFromSession(ctx);
  });

  pi.on("turn_end", async (_event, ctx) => {
    await refreshReadmeStatus(ctx);
    updateFromSession(ctx);
  });

  pi.on("agent_end", async (_event, ctx) => {
    updateFromSession(ctx);
  });

  pi.on("model_select", async (_event, ctx) => {
    latestModelId = ctx.model?.id;
    updateFromSession(ctx);
  });

  pi.on("session_shutdown", async (_event, ctx) => {
    ctx.ui.setStatus(README_STATUS_KEY, undefined);
    ctx.ui.setStatus(CONTEXT_STATUS_KEY, undefined);
    counter.free();
  });
}
