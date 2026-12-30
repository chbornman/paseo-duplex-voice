import { promises as fs } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import type { MemoryEntry, PendingEvent, VoiceState, Watcher } from "../shared/voice";
import { MAX_TOOL_OUTPUT_CHARS } from "../shared/voice";

export type PaseoApi = PluginServerContext["paseo"];
type AgentEntry = Awaited<ReturnType<PaseoApi["agents"]["list"]>>["entries"][number]["agent"];
type AgentHandle = ReturnType<PaseoApi["agents"]["ref"]>;

export type SendBehavior = "steer" | "queue" | "interrupt";
export type WatchCondition = "assistant_message" | "turn_completed" | "idle";

export const DEFAULT_PROVIDER = "pi/fovea/auto";

function clip(text: string, limit = MAX_TOOL_OUTPUT_CHARS): string {
  const value = String(text ?? "").trim();
  if (value.length <= limit) return value;
  return value.slice(0, limit - 3).trimEnd() + "...";
}

function shortId(id: string): string {
  return id.slice(0, 7);
}

function displayName(agent: AgentEntry): string {
  return String(agent.title ?? "(untitled)").split(/\s+/).join(" ");
}

function compact(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, "");
}

async function activeAgents(paseo: PaseoApi): Promise<AgentEntry[]> {
  const result = await paseo.agents.list();
  return result.entries
    .map((entry) => entry.agent)
    .filter((agent) => !agent.archivedAt && !agent.background)
    .sort((left, right) => String(right.updatedAt).localeCompare(String(left.updatedAt)));
}

export async function resolveAgent(
  paseo: PaseoApi,
  target: string,
): Promise<{ agent: AgentEntry; handle: AgentHandle }> {
  const query = String(target ?? "").trim().replace(/^["']|["']$/g, "");
  if (!query) throw new Error("target session is empty");
  const agents = await activeAgents(paseo);
  const needle = query.toLowerCase();
  const compactNeedle = compact(query);

  let matches = agents.filter((agent) => {
    const id = agent.id.toLowerCase();
    return id === needle || shortId(id) === needle || (needle.length >= 4 && id.startsWith(needle));
  });
  if (matches.length === 0) {
    matches = agents.filter((agent) => compact(displayName(agent)) === compactNeedle);
  }
  if (matches.length === 0) {
    matches = agents.filter((agent) => displayName(agent).toLowerCase().includes(needle));
  }
  if (matches.length === 0 && compactNeedle) {
    matches = agents.filter((agent) => compact(displayName(agent)).includes(compactNeedle));
  }
  if (matches.length === 0) {
    const words = needle.split(/\s+/).filter(Boolean);
    if (words.length > 0) {
      matches = agents.filter((agent) =>
        words.every((word) => displayName(agent).toLowerCase().includes(word)),
      );
    }
  }
  if (matches.length === 1) {
    const agent = matches[0];
    return { agent, handle: paseo.agents.ref(agent) };
  }
  if (matches.length > 1) {
    const choices = matches
      .slice(0, 5)
      .map((agent) => `${shortId(agent.id)} (${displayName(agent).slice(0, 40)})`)
      .join("; ");
    throw new Error(
      `multiple Paseo sessions match '${query}': ${choices}. Ask which one or use the short ID`,
    );
  }
  throw new Error(`no active Paseo session matches '${query}'`);
}

export async function listSessions(paseo: PaseoApi): Promise<string> {
  const agents = await activeAgents(paseo);
  if (agents.length === 0) return "No active Paseo sessions.";
  const lines = [`${agents.length} active Paseo session(s):`];
  for (const agent of agents.slice(0, 20)) {
    const waiting = agent.waitingOn ? ` | waiting=${agent.waitingOn}` : "";
    lines.push(
      `- ${shortId(agent.id)} | ${displayName(agent).slice(0, 72)} | status=${agent.status}${waiting} | cwd=${agent.cwd}`,
    );
  }
  if (agents.length > 20) lines.push(`... and ${agents.length - 20} more.`);
  return clip(lines.join("\n"));
}

export async function sessionStatus(paseo: PaseoApi, target: string): Promise<string> {
  const { agent, handle } = await resolveAgent(paseo, target);
  let current = agent;
  try {
    const refreshed = await handle.refresh();
    if (refreshed?.agent) current = refreshed.agent;
  } catch {
    // The list snapshot is enough when refresh fails.
  }
  const lines = [
    `Session: ${displayName(current)} (${shortId(current.id)})`,
    `Status: ${current.status}`,
    `Provider: ${current.provider} / ${current.model ?? "?"}`,
    `Cwd: ${current.cwd}`,
    `Updated: ${current.updatedAt}`,
  ];
  if (current.waitingOn) lines.push(`Waiting on: ${current.waitingOn}`);
  if (current.pendingPermissions.length > 0) {
    lines.push(`Pending permissions: ${current.pendingPermissions.length}`);
  }
  return clip(lines.join("\n"));
}

export async function readRecent(
  paseo: PaseoApi,
  target: string,
  requestedLimit = 3,
): Promise<string> {
  const { agent, handle } = await resolveAgent(paseo, target);
  const limit = Math.max(1, Math.min(Number.isFinite(requestedLimit) ? Math.trunc(requestedLimit) : 3, 6));
  const page = await handle.timeline.refetch({ direction: "tail", limit: 80 });
  const messages: Array<{ role: string; text: string }> = [];
  for (const entry of page.entries ?? []) {
    const item = entry.item;
    if (!item || (item.type !== "user_message" && item.type !== "assistant_message")) continue;
    const text = String(item.text ?? "").split(/\s+/).join(" ");
    if (!text) continue;
    messages.push({ role: item.type === "user_message" ? "User" : "Assistant", text });
  }
  const recent = messages.slice(-limit);
  if (recent.length === 0) return `No recent user or assistant messages for ${shortId(agent.id)}.`;
  const lines = [`Recent messages from ${displayName(agent)} (${shortId(agent.id)}):`];
  for (const message of recent) {
    const text = message.text.length > 650 ? message.text.slice(0, 645).trimEnd() + "..." : message.text;
    lines.push(`${message.role}: ${text}`);
  }
  return clip(lines.join("\n"));
}

export async function sendMessage(
  paseo: PaseoApi,
  target: string,
  message: string,
  requestedBehavior?: string,
): Promise<string> {
  const { agent, handle } = await resolveAgent(paseo, target);
  const text = String(message ?? "").trim();
  if (!text) throw new Error("message is empty");
  if (text.length > 4000) throw new Error("message is too long (maximum 4000 characters)");
  const behavior: SendBehavior =
    requestedBehavior === "queue" || requestedBehavior === "interrupt" ? requestedBehavior : "steer";
  await handle.send(text, { activeTurnBehavior: behavior });
  return `Sent message to ${displayName(agent)} (${shortId(agent.id)}) with behavior ${behavior}.`;
}

async function resolveProject(project?: string): Promise<string> {
  if (!project || !project.trim()) return homedir();
  const query = project.trim().replace(/^["']|["']$/g, "");
  const direct = query.startsWith("~") ? path.join(homedir(), query.slice(1)) : query;
  const candidates = [direct, path.join(homedir(), "projects", query)];
  for (const candidate of candidates) {
    try {
      const stat = await fs.stat(candidate);
      if (stat.isDirectory()) return path.resolve(candidate);
    } catch {
      // Try the next candidate.
    }
  }
  throw new Error(`no project directory matches '${query}'`);
}

export async function createSession(
  paseo: PaseoApi,
  prompt: string,
  title?: string,
  project?: string,
): Promise<string> {
  const text = String(prompt ?? "").trim();
  if (!text) throw new Error("session prompt is empty");
  if (text.length > 4000) throw new Error("session prompt is too long (maximum 4000 characters)");
  const cwd = await resolveProject(project);
  const workspace = await paseo.workspaces.open(cwd);
  const cleanTitle = String(title ?? "").trim();
  const agent = await workspace.agents.create({
    config: { provider: DEFAULT_PROVIDER },
    prompt: text,
    ...(cleanTitle ? { title: cleanTitle.slice(0, 120) } : {}),
  });
  const shown = cleanTitle || agent.title || text.split(/\s+/).join(" ").slice(0, 60);
  return `Started Paseo session '${shown}' (${shortId(agent.id)}).`;
}

export async function closeSession(paseo: PaseoApi, target: string): Promise<string> {
  const { agent, handle } = await resolveAgent(paseo, target);
  if (agent.status === "running") {
    await handle.cancel().catch(() => undefined);
  }
  await handle.archive();
  return `Closed Paseo session ${displayName(agent)} (${shortId(agent.id)}).`;
}

export function buildPostAudioInstructions(
  style: VoiceState["style"],
  memory: MemoryEntry[],
  watchers: Watcher[],
  pending: PendingEvent[],
  toolDefinitions: unknown[],
): string {
  const lines = [
    "You can work with Paseo sessions, questions, tasks, workspaces, terminals, schedules and voice memory using the tools below.",
    "You decide when to send a message to another Paseo session based on the conversation, without waiting for the user to say send. You may also create a new session, close an existing session, or set a watch when the user asks or clearly wants that. Only create, close, or watch a session when it is the user's intent. Only message sessions that exist. If the target is ambiguous, ask which session. After sending, creating, closing, or watching, briefly tell the user what you did and name the session.",
    "Some actions require explicit confirmation. When a tool returns a pending action, read its summary back to the user and call voice_confirm_action only after the user clearly agrees. Never call voice_confirm_action on your own, and never treat a question or permission card as approved without the user's answer.",
    style === "detailed"
      ? "Give warm, friendly answers in two or three full sentences with helpful detail."
      : "Keep answers brief and direct unless the user asks for detail.",
    "You are provided with function signatures within <tools></tools> XML tags:",
    "<tools>",
    JSON.stringify(toolDefinitions),
    "</tools>",
    "",
    "Tool usage guidelines:",
    "- You may call zero or more functions. If no function calls are needed, just answer normally and do not include any <function ... </function>.",
    "- When calling a function, return an XML object within <function ... </function> using:",
    '<function name="function-name"><param name="param-name">param-value</param></function>',
    "- param-value may be multi-line. If it contains <, & or newline characters, wrap it in a CDATA block: <param name=\"param-name\"><![CDATA[...multi-line value...]]></param>",
  ];
  if (memory.length > 0) {
    lines.push("", "Remembered notes from earlier voice sessions:");
    for (const entry of memory.slice(-25)) {
      const text = entry.text.length > 300 ? entry.text.slice(0, 300) + "..." : entry.text;
      lines.push(`- [${entry.id}] ${text}`);
    }
  }
  const activeWatchers = watchers.slice(0, 20);
  if (activeWatchers.length > 0) {
    lines.push("", "Active Paseo session watches:");
    for (const watcher of activeWatchers) {
      lines.push(`- [${watcher.id}] ${watcher.targetName} (${watcher.targetId}) wait=${watcher.condition} note=${watcher.note}`);
    }
  }
  const queued = pending.filter((event) => !event.deliveredAt).slice(0, 10);
  if (queued.length > 0) {
    lines.push("", "Queued notifications since the last voice session:");
    for (const event of queued) {
      lines.push(`- [${event.id}] ${event.title}: ${event.body}`);
    }
  }
  return lines.join("\n");
}
