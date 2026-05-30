import { access, readFile } from "node:fs/promises";
import { constants } from "node:fs";
import os from "node:os";
import { basename, dirname, join } from "node:path";
import { execFile as execFileCallback } from "node:child_process";
import { promisify } from "node:util";
import { formatSkillsForPrompt, type BuildSystemPromptOptions, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { AssistantMessage, Message, ToolCall } from "@earendil-works/pi-ai";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { encoding_for_model, get_encoding, type Tiktoken } from "tiktoken";

const execFile = promisify(execFileCallback);

type CategoryKey = "systemInstructions" | "contextFiles" | "skills" | "toolResults" | "messages";
type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | string;

type SegmentSpec = {
  key: CategoryKey;
  longLabel: string;
  shortLabel: string;
  letterLabel: string;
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

type GitInfo = {
  root: string | null;
  branch: string | null;
  dirty: boolean;
  ahead: number;
  behind: number;
};

type FooterState = {
  snapshot?: Snapshot;
  promptSegments?: PromptSegments;
  modelId?: string;
  git: GitInfo;
  heading?: string;
  cwd: string;
  thinkingLevel: ThinkingLevel;
};

const SEGMENTS: SegmentSpec[] = [
  { key: "systemInstructions", longLabel: "system", shortLabel: "sys", letterLabel: "S", color: "accent" },
  { key: "contextFiles", longLabel: "files", shortLabel: "ctx", letterLabel: "C", color: "warning" },
  { key: "skills", longLabel: "skills", shortLabel: "skills", letterLabel: "K", color: "success" },
  { key: "toolResults", longLabel: "tools", shortLabel: "tools", letterLabel: "T", color: "error" },
  { key: "messages", longLabel: "chat", shortLabel: "msgs", letterLabel: "M", color: "text" },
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

async function git(args: string[], cwd: string): Promise<string | undefined> {
  try {
    const { stdout } = await execFile("git", args, { cwd });
    return stdout.trim();
  } catch {
    return undefined;
  }
}

async function getGitInfo(cwd: string): Promise<GitInfo> {
  const root = await git(["rev-parse", "--show-toplevel"], cwd);
  if (!root) {
    return { root: null, branch: null, dirty: false, ahead: 0, behind: 0 };
  }

  const status = await git(["status", "--porcelain=2", "--branch"], cwd);
  let branch: string | null = null;
  let dirty = false;
  let ahead = 0;
  let behind = 0;

  if (status) {
    for (const line of status.split(/\r?\n/)) {
      if (!line) continue;
      if (line.startsWith("# branch.head ")) {
        branch = line.slice("# branch.head ".length).trim();
        if (branch === "(detached)") branch = "detached";
      } else if (line.startsWith("# branch.ab ")) {
        const match = line.match(/^# branch\.ab \+(\d+) \-(\d+)$/);
        if (match) {
          ahead = Number(match[1] || 0);
          behind = Number(match[2] || 0);
        }
      } else if (!line.startsWith("# ")) {
        dirty = true;
      }
    }
  }

  if (!branch) {
    branch = (await git(["symbolic-ref", "--quiet", "--short", "HEAD"], cwd))
      ?? (await git(["rev-parse", "--short", "HEAD"], cwd))
      ?? "detached";
  }

  return { root, branch, dirty, ahead, behind };
}

function extractHeading(content: string): string | undefined {
  const match = content.match(/^#\s+(.+)$/m);
  return match?.[1]?.trim() || undefined;
}

async function readHeadingAt(path: string): Promise<string | undefined> {
  try {
    await access(path, constants.F_OK);
  } catch {
    return undefined;
  }
  return extractHeading(await readFile(path, "utf8"));
}

async function getReadmeHeading(cwd: string, gitRoot: string | null): Promise<string | undefined> {
  if (!gitRoot) {
    return readHeadingAt(join(cwd, "README.md"));
  }

  let dir = cwd;
  while (true) {
    const heading = await readHeadingAt(join(dir, "README.md"));
    if (heading) return heading;
    if (dir === gitRoot) break;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }

  return undefined;
}

function formatContextFilesSection(contextFiles: BuildSystemPromptOptions["contextFiles"]): string {
  if (!contextFiles?.length) return "";
  let section = "\n\n<project_context>\n\n";
  section += "Project-specific instructions and guidelines:\n\n";
  for (const { path, content } of contextFiles) {
    section += `<project_instructions path="${path}">\n${content}\n</project_instructions>\n\n`;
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
  if (message.role === "user") return countUnknownContent(message.content, counter, modelId);
  if (message.role === "toolResult") return countUnknownContent(message.content, counter, modelId);

  let total = 0;
  for (const item of message.content) {
    if (item.type === "text") total += counter.count(item.text, modelId);
    else if (item.type === "toolCall") total += countToolCall(item, counter, modelId);
  }
  return total;
}

function countUnknownContent(content: unknown, counter: TokenCounter, modelId?: string): number {
  if (typeof content === "string") return counter.count(content, modelId);
  if (!Array.isArray(content)) return 0;

  let total = 0;
  for (const item of content) {
    if (!item || typeof item !== "object") continue;
    const typed = item as Record<string, unknown>;
    if (typed.type === "text" && typeof typed.text === "string") total += counter.count(typed.text, modelId);
    else if (typed.type === "image") total += 12;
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
    if (message.role === "toolResult") toolResults += count;
    else regularMessages += count;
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
    if (entry.type === "message") messages.push(entry.message as Message);
  }
  return countMessages(messages, counter, modelId);
}

function getSessionCost(ctx: ExtensionContext): number {
  let cost = 0;
  for (const entry of ctx.sessionManager.getBranch()) {
    if (entry.type === "message" && entry.message.role === "assistant") {
      const message = entry.message as AssistantMessage;
      cost += message.usage?.cost?.total || 0;
    }
  }
  return cost;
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
  if (!snapshot.contextWindow || snapshot.contextWindow <= 0) return theme.fg("dim", "░".repeat(width));

  const cells = Array.from({ length: width }, () => theme.fg("dim", "░"));
  const usedCells = Math.min(width, Math.round((snapshot.totalUsed / snapshot.contextWindow) * width));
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

function normalizeLabel(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, "");
}

function shortenHeading(heading: string): string {
  return heading.split(/\s*[:-]\s*/, 1)[0]!.trim() || heading.trim();
}

function homeRelativePath(cwd: string): string {
  const home = os.homedir();
  if (cwd === home) return "~";
  if (cwd.startsWith(`${home}/`)) return `~${cwd.slice(home.length)}`;
  return cwd;
}

function shortenPath(cwd: string, level: number): string {
  const display = homeRelativePath(cwd);
  if (level <= 0) return display;
  const parts = display.split("/");
  if (parts.length <= 1) return display;

  const rootPrefix = display.startsWith("/") ? "/" : "";
  const keep = level === 1 ? 3 : level === 2 ? 2 : 1;
  const tail = parts.slice(-keep).join("/");
  if (display.startsWith("~/")) return `~/${tail}`;
  if (display === "~") return display;
  return rootPrefix ? `${rootPrefix}${tail}` : tail;
}

function formatBranch(gitInfo: GitInfo): string | undefined {
  if (!gitInfo.branch) return undefined;
  let text = gitInfo.branch;
  if (gitInfo.dirty) text += "*";
  if (gitInfo.ahead > 0) text += ` ↑${gitInfo.ahead}`;
  if (gitInfo.behind > 0) text += ` ↓${gitInfo.behind}`;
  return text;
}

function formatHeading(heading: string | undefined, cwd: string, gitInfo: GitInfo): string | undefined {
  if (!heading) return undefined;
  const candidate = shortenHeading(heading);
  const cwdBase = basename(cwd);
  const repoBase = gitInfo.root ? basename(gitInfo.root) : cwdBase;
  const normalized = normalizeLabel(candidate);
  const normalizedCwd = normalizeLabel(cwdBase);
  const normalizedRepo = normalizeLabel(repoBase);
  if (
    normalized && (
      normalized === normalizedCwd
      || normalized === normalizedRepo
      || normalized.startsWith(normalizedCwd)
      || normalized.startsWith(normalizedRepo)
    )
  ) {
    return undefined;
  }
  return candidate;
}

function renderBreakdown(snapshot: Snapshot, theme: ExtensionContext["ui"]["theme"], hasPromptSegments: boolean, mode: 0 | 1 | 2): string {
  const promptKeys = new Set<CategoryKey>(["systemInstructions", "contextFiles", "skills"]);
  return SEGMENTS.map((segment) => {
    const label = mode === 0 ? segment.longLabel : mode === 1 ? segment.shortLabel : segment.letterLabel;
    const value = !hasPromptSegments && promptKeys.has(segment.key) ? "?" : formatCompactTokens(snapshot[segment.key]);
    return `${colorize(theme, segment.color, label)} ${value}`;
  }).join(" ");
}

function formatCost(cost: number): string | undefined {
  if (!cost || !Number.isFinite(cost) || cost <= 0) return undefined;
  return `$${cost.toFixed(2)}`;
}

function formatModel(ctx: ExtensionContext, thinkingLevel: ThinkingLevel, variant: 0 | 1 | 2): string | undefined {
  const model = ctx.model;
  if (!model) return undefined;

  if (variant === 0) return `${model.provider}/${model.id}/${thinkingLevel}`;
  if (variant === 1) return `${model.id}/${thinkingLevel}`;
  return model.id;
}

function getBarWidths(width: number): number[] {
  const max = Math.max(8, Math.min(24, Math.round(width * 0.17)));
  const min = Math.max(6, Math.min(max, Math.round(width * 0.10)));
  const values: number[] = [];
  for (let w = max; w >= min; w -= w > 12 ? 2 : 1) values.push(w);
  if (!values.includes(min)) values.push(min);
  return values;
}

function renderContext(snapshot: Snapshot | undefined, theme: ExtensionContext["ui"]["theme"], barWidth: number, detailLevel: 0 | 1 | 2): string {
  const bar = snapshot ? renderBar(snapshot, barWidth, theme) : theme.fg("dim", "░".repeat(barWidth));
  if (!snapshot) {
    if (detailLevel === 0) return `${bar} ?% ?/?`;
    if (detailLevel === 1) return `${bar} ?%`;
    return bar;
  }

  const percent = snapshot.percentUsed === null ? "?%" : `${Math.round(snapshot.percentUsed)}%`;
  const usedTotal = `${formatCompactTokens(snapshot.totalUsed)}/${formatCompactTokens(snapshot.contextWindow)}`;
  if (detailLevel === 0) return `${bar} ${percent} ${usedTotal}`;
  if (detailLevel === 1) return `${bar} ${percent}`;
  return bar;
}

function truncateSection(text: string, width: number): string {
  return truncateToWidth(text, width);
}

function buildFooterLine(ctx: ExtensionContext, state: FooterState, theme: ExtensionContext["ui"]["theme"], width: number): string {
  const barWidths = getBarWidths(width);
  let costVisible = true;
  let modelVariant: 0 | 1 | 2 = 0;
  let breakdownVariant: 0 | 1 | 2 | 3 = 0;
  let cwdVariant = 0;
  let branchVisible = true;
  let headingVariant = 0;
  let contextDetail: 0 | 1 | 2 = 0;
  let barIndex = 0;

  const branchText = formatBranch(state.git);
  const headingText = formatHeading(state.heading, state.cwd, state.git);
  const headingVariants = headingText
    ? [headingText, truncateSection(headingText, 24), truncateSection(headingText, 14), undefined]
    : [undefined, undefined, undefined, undefined];

  const buildSections = () => {
    const sections: string[] = [];
    const cwdText = theme.fg("dim", shortenPath(state.cwd, cwdVariant));
    const branch = branchVisible ? branchText : undefined;
    const heading = headingVariants[Math.min(headingVariant, headingVariants.length - 1)];
    const context = renderContext(state.snapshot, theme, barWidths[Math.min(barIndex, barWidths.length - 1)]!, contextDetail);
    const breakdown = breakdownVariant < 3 && state.snapshot
      ? renderBreakdown(state.snapshot, theme, Boolean(state.promptSegments), breakdownVariant as 0 | 1 | 2)
      : undefined;
    const model = formatModel(ctx, state.thinkingLevel, modelVariant);
    const cost = costVisible ? formatCost(getSessionCost(ctx)) : undefined;

    sections.push(cwdText);
    if (branch) sections.push(theme.fg("warning", branch));
    if (heading) sections.push(theme.fg("accent", heading));
    sections.push(context);
    if (breakdown) sections.push(breakdown);
    if (model) sections.push(theme.fg("dim", model));
    if (cost) sections.push(theme.fg("dim", cost));
    return sections;
  };

  const separator = theme.fg("dim", " · ");
  const render = () => buildSections().join(separator);

  const degrade = () => {
    if (costVisible) {
      costVisible = false;
      return true;
    }
    if (modelVariant === 0) {
      modelVariant = 1;
      return true;
    }
    if (modelVariant === 1) {
      modelVariant = 2;
      return true;
    }
    if (breakdownVariant < 3) {
      breakdownVariant++;
      return true;
    }
    if (cwdVariant < 3) {
      cwdVariant++;
      return true;
    }
    if (branchVisible && branchText) {
      branchVisible = false;
      return true;
    }
    if (headingVariant < headingVariants.length - 1) {
      headingVariant++;
      return true;
    }
    if (contextDetail < 2) {
      contextDetail++;
      return true;
    }
    if (barIndex < barWidths.length - 1) {
      barIndex++;
      return true;
    }
    return false;
  };

  let line = render();
  while (visibleWidth(line) > width && degrade()) {
    line = render();
  }

  return truncateToWidth(line, width);
}

export default function (pi: ExtensionAPI) {
  const counter = new TokenCounter();
  let requestRender: (() => void) | undefined;
  let footerInstalled = false;

  const state: FooterState = {
    git: { root: null, branch: null, dirty: false, ahead: 0, behind: 0 },
    cwd: process.cwd(),
    thinkingLevel: "medium",
  };

  const refreshMeta = async (cwd: string) => {
    state.cwd = cwd;
    state.git = await getGitInfo(cwd);
    state.heading = await getReadmeHeading(cwd, state.git.root);
    requestRender?.();
  };

  const updateSessionSnapshot = (ctx: ExtensionContext, source: Snapshot["source"] = "session") => {
    state.modelId = ctx.model?.id;
    state.snapshot = buildSnapshot(state.promptSegments, countBranchMessages(ctx, counter, state.modelId), ctx, source);
    requestRender?.();
  };

  const ensureFooter = (ctx: ExtensionContext) => {
    if (footerInstalled) return;
    footerInstalled = true;
    ctx.ui.setFooter((tui, theme, footerData) => {
      requestRender = () => tui.requestRender();
      const unsubBranch = footerData.onBranchChange(() => {
        void refreshMeta(state.cwd);
        tui.requestRender();
      });
      return {
        invalidate() {},
        render(width: number): string[] {
          return [buildFooterLine(ctx, state, theme, width)];
        },
        dispose() {
          requestRender = undefined;
          unsubBranch();
        },
      };
    });
  };

  pi.on("session_start", async (_event, ctx) => {
    state.promptSegments = undefined;
    state.thinkingLevel = pi.getThinkingLevel();
    ensureFooter(ctx);
    await refreshMeta(ctx.cwd);
    updateSessionSnapshot(ctx, "session");
  });

  pi.on("before_agent_start", async (event, ctx) => {
    state.modelId = ctx.model?.id;
    state.promptSegments = getPromptSegments(event.systemPrompt, event.systemPromptOptions, counter, state.modelId);
    state.snapshot = buildSnapshot(state.promptSegments, countBranchMessages(ctx, counter, state.modelId), ctx, "before_agent_start");
    requestRender?.();
  });

  pi.on("context", async (event, ctx) => {
    state.modelId = ctx.model?.id;
    state.snapshot = buildSnapshot(state.promptSegments, countMessages(event.messages as Message[], counter, state.modelId), ctx, "context");
    requestRender?.();
  });

  pi.on("message_end", async (_event, ctx) => {
    updateSessionSnapshot(ctx, "session");
  });

  pi.on("turn_end", async (_event, ctx) => {
    await refreshMeta(ctx.cwd);
    updateSessionSnapshot(ctx, "session");
  });

  pi.on("agent_end", async (_event, ctx) => {
    updateSessionSnapshot(ctx, "session");
  });

  pi.on("model_select", async (_event, ctx) => {
    state.modelId = ctx.model?.id;
    updateSessionSnapshot(ctx, "session");
  });

  pi.on("thinking_level_select", async (event, _ctx) => {
    state.thinkingLevel = event.level;
    requestRender?.();
  });

  pi.on("session_shutdown", async (_event, ctx) => {
    ctx.ui.setFooter(undefined);
    footerInstalled = false;
    counter.free();
  });
}
