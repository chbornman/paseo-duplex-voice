import { resolveAgent, type PaseoApi } from "../paseo-tools";
import type { NavigationCommand } from "../../shared/voice";
import { MAX_TOOL_OUTPUT_CHARS } from "../../shared/voice";
import { stringArg, type DuplexTool, type ToolRuntime } from "./types";

const MAX_LIST_ITEMS = 20;

type WorkspaceEntry = Awaited<ReturnType<PaseoApi["workspaces"]["list"]>>["entries"][number];
type TerminalEntry = Awaited<ReturnType<PaseoApi["terminals"]["list"]>>["entries"][number];

function clip(text: string, limit = MAX_TOOL_OUTPUT_CHARS): string {
  const value = String(text ?? "").trim();
  if (value.length <= limit) return value;
  return value.slice(0, limit - 3).trimEnd() + "...";
}

function shortId(id: string): string {
  return id.slice(0, 7);
}

function collapse(value: unknown): string {
  return String(value ?? "").split(/\s+/).join(" ").trim();
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Runs a tool body and returns a spoken, actionable error string instead of throwing. */
async function attempt(action: string, run: () => Promise<string>): Promise<string> {
  try {
    return await run();
  } catch (error) {
    return `Could not ${action}: ${messageOf(error)}`;
  }
}

function normalized(value: string): string {
  return collapse(value).toLowerCase();
}

function compactText(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, "");
}

function cleanQuery(raw: unknown): string {
  return String(raw ?? "").trim().replace(/^["']|["']$/g, "").trim();
}

function pathBasename(value: string): string {
  const trimmed = value.trim().replace(/[\\/]+$/, "");
  const parts = trimmed.split(/[\\/]/);
  return parts[parts.length - 1] ?? "";
}

/** Some hosts attach a serverId to entity snapshots; the typed PaseoApi does not. Include it only when present. */
function serverIdOf(value: unknown): string | undefined {
  if (!value || typeof value !== "object") return undefined;
  const serverId = (value as Record<string, unknown>).serverId;
  return typeof serverId === "string" && serverId.trim() ? serverId.trim() : undefined;
}

function displayWorkspaceName(workspace: WorkspaceEntry): string {
  return collapse(workspace.name) || collapse(workspace.title) || "(untitled)";
}

function workspaceCwd(workspace: WorkspaceEntry): string {
  return workspace.workspaceDirectory || workspace.projectRootPath || "";
}

function displayTerminalName(terminal: TerminalEntry): string {
  return collapse(terminal.title) || collapse(terminal.name) || "(untitled)";
}

interface ResolvableCandidate {
  id: string;
  names: readonly string[];
  cwds: readonly string[];
}

/**
 * Resolves one candidate by exact ID, ID prefix (at least 4 characters), exact or
 * contained name, then exact or contained cwd. The first tier with matches wins;
 * more than one match in that tier is an ambiguity the caller must ask about.
 */
function resolveCandidate<T>(
  items: readonly { candidate: ResolvableCandidate; value: T }[],
  rawTarget: string,
  label: string,
  describe: (value: T) => string,
): T {
  const query = cleanQuery(rawTarget);
  if (!query) throw new Error(`${label} target is empty`);
  const needle = query.toLowerCase();
  const compactNeedle = compactText(query);

  const tiers: Array<(candidate: ResolvableCandidate) => boolean> = [
    (candidate) => candidate.id.toLowerCase() === needle,
    (candidate) => needle.length >= 4 && candidate.id.toLowerCase().startsWith(needle),
    (candidate) =>
      candidate.names.some(
        (name) =>
          normalized(name) === needle ||
          (compactNeedle.length > 0 && compactText(name) === compactNeedle),
      ),
    (candidate) =>
      candidate.names.some(
        (name) =>
          normalized(name).includes(needle) ||
          (compactNeedle.length > 0 && compactText(name).includes(compactNeedle)),
      ),
    (candidate) =>
      candidate.cwds.some((cwd) => cwd && cwd.trim().toLowerCase() === needle),
    (candidate) =>
      candidate.cwds.some(
        (cwd) => cwd && normalized(pathBasename(cwd)) === needle,
      ),
    (candidate) => candidate.cwds.some((cwd) => cwd && cwd.toLowerCase().includes(needle)),
  ];

  for (const tier of tiers) {
    const matches = items.filter((item) => tier(item.candidate));
    if (matches.length === 1) return matches[0].value;
    if (matches.length > 1) {
      const choices = matches
        .slice(0, 5)
        .map((item) => `${item.value && describe(item.value)}`)
        .join("; ");
      throw new Error(
        `multiple ${label}s match '${query}': ${choices}. Ask which one or use the full ID`,
      );
    }
  }
  throw new Error(`no ${label} matches '${query}'`);
}

async function activeWorkspaces(paseo: PaseoApi): Promise<WorkspaceEntry[]> {
  const result = await paseo.workspaces.list();
  return (result.entries ?? []).filter((workspace) => !workspace.archivingAt);
}

async function resolveWorkspace(paseo: PaseoApi, target: string): Promise<WorkspaceEntry> {
  const workspaces = await activeWorkspaces(paseo);
  try {
    return resolveCandidate(
      workspaces.map((workspace) => ({
        candidate: {
          id: workspace.id,
          names: [workspace.name, workspace.title ?? ""].filter(Boolean),
          cwds: [workspace.workspaceDirectory ?? "", workspace.projectRootPath ?? ""],
        },
        value: workspace,
      })),
      target,
      "workspace",
      (workspace) => `${workspace.id} (${displayWorkspaceName(workspace)})`,
    );
  } catch (error) {
    if (messageOf(error).startsWith("no workspace matches")) {
      throw new Error(`${messageOf(error)}. Use paseo_list_workspaces to see available workspaces`);
    }
    throw error;
  }
}

async function terminalsInWorkspace(
  paseo: PaseoApi,
  workspaceId: string,
): Promise<TerminalEntry[]> {
  const result = await paseo.terminals.list({ workspaceId });
  return result.entries ?? [];
}

async function resolveTerminal(
  paseo: PaseoApi,
  workspace: WorkspaceEntry,
  terminalTarget: string,
): Promise<TerminalEntry> {
  const terminals = await terminalsInWorkspace(paseo, workspace.id);
  if (!terminalTarget.trim()) {
    if (terminals.length === 1) return terminals[0];
    if (terminals.length === 0) {
      throw new Error(
        `workspace ${displayWorkspaceName(workspace)} (${workspace.id}) has no terminals`,
      );
    }
    const choices = terminals
      .slice(0, 5)
      .map((terminal) => `${terminal.id} (${displayTerminalName(terminal)})`)
      .join("; ");
    throw new Error(
      `multiple terminals in workspace ${displayWorkspaceName(workspace)}: ${choices}. Ask which terminal or use its ID`,
    );
  }
  try {
    return resolveCandidate(
      terminals.map((terminal) => ({
        candidate: {
          id: terminal.id,
          names: [terminal.name, terminal.title ?? ""].filter(Boolean),
          cwds: [terminal.cwd],
        },
        value: terminal,
      })),
      terminalTarget,
      "terminal",
      (terminal) => `${terminal.id} (${displayTerminalName(terminal)})`,
    );
  } catch (error) {
    if (messageOf(error).startsWith("no terminal matches")) {
      throw new Error(
        `${messageOf(error)} in workspace ${displayWorkspaceName(workspace)} (${workspace.id}). Use paseo_list_terminals to see available terminals`,
      );
    }
    throw error;
  }
}

function formatList(header: string, lines: string[]): string {
  const shown = lines.slice(0, MAX_LIST_ITEMS);
  const result = [header, ...shown];
  if (lines.length > MAX_LIST_ITEMS) {
    result.push(`... and ${lines.length - MAX_LIST_ITEMS} more.`);
  }
  return clip(result.join("\n"));
}

async function listWorkspaces(paseo: PaseoApi): Promise<string> {
  const workspaces = await activeWorkspaces(paseo);
  if (workspaces.length === 0) return "No active Paseo workspaces.";
  return formatList(
    `${workspaces.length} active Paseo workspace(s):`,
    workspaces.map(
      (workspace) =>
        `- ${workspace.id} | ${displayWorkspaceName(workspace)} | status=${workspace.status ?? "?"} | cwd=${workspaceCwd(workspace)}`,
    ),
  );
}

async function listTerminals(paseo: PaseoApi, workspaceTarget?: string): Promise<string> {
  const workspace = workspaceTarget?.trim()
    ? await resolveWorkspace(paseo, workspaceTarget)
    : undefined;
  const result = workspace
    ? { entries: await terminalsInWorkspace(paseo, workspace.id) }
    : await paseo.terminals.list();
  const terminals = result.entries ?? [];
  if (terminals.length === 0) {
    return workspace
      ? `No terminals in workspace ${displayWorkspaceName(workspace)} (${workspace.id}).`
      : "No Paseo terminals.";
  }
  return formatList(
    workspace
      ? `${terminals.length} terminal(s) in workspace ${displayWorkspaceName(workspace)} (${workspace.id}):`
      : `${terminals.length} Paseo terminal(s):`,
    terminals.map(
      (terminal) =>
        `- ${terminal.id} | ${displayTerminalName(terminal)} | workspace=${terminal.workspaceId} | cwd=${terminal.cwd}`,
    ),
  );
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validatePanelParams(value: unknown): Record<string, string | number> | undefined {
  if (value === undefined) return undefined;
  if (!isPlainObject(value)) {
    throw new Error("panel params must be a flat object with string or number values");
  }
  const params: Record<string, string | number> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (!key.trim()) throw new Error("panel params must not contain empty keys");
    if (typeof entry === "string") {
      params[key] = entry;
    } else if (typeof entry === "number" && Number.isFinite(entry)) {
      params[key] = entry;
    } else {
      throw new Error(`panel param '${key}' must be a string or number`);
    }
  }
  return Object.keys(params).length > 0 ? params : undefined;
}

function validateStringParams(value: unknown, label: string): Record<string, string> | undefined {
  if (value === undefined) return undefined;
  if (!isPlainObject(value)) {
    throw new Error(`${label} params must be an object with string values`);
  }
  const params: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (!key.trim()) throw new Error(`${label} params must not contain empty keys`);
    if (typeof entry !== "string") {
      throw new Error(`${label} param '${key}' must be a string`);
    }
    params[key] = entry;
  }
  return Object.keys(params).length > 0 ? params : undefined;
}

async function sendCommand(runtime: ToolRuntime, command: NavigationCommand): Promise<void> {
  await runtime.navigation.send(command);
}

export function navigationTools(runtime: ToolRuntime): DuplexTool[] {
  return [
    {
      name: "paseo_list_workspaces",
      description:
        "List active Paseo workspaces with ID, name, status and working directory. Use the IDs to resolve spoken workspace targets.",
      parameters: { type: "object", properties: {} },
      execute: () => attempt("list workspaces", () => listWorkspaces(runtime.paseo)),
    },
    {
      name: "paseo_list_terminals",
      description:
        "List Paseo terminals with ID, name, workspace ID and working directory. Optionally limit to one workspace by ID, prefix, name, or cwd.",
      parameters: {
        type: "object",
        properties: {
          workspace: {
            type: "string",
            description: "Optional workspace ID, prefix, name, or cwd to limit terminals to one workspace.",
          },
        },
      },
      execute: (args) =>
        attempt("list terminals", () =>
          listTerminals(runtime.paseo, stringArg(args, "workspace")),
        ),
    },
    {
      name: "paseo_open_session",
      description:
        "Open and focus a Paseo session in the Paseo UI. Resolve the session by short ID or name first if unsure.",
      parameters: {
        type: "object",
        properties: {
          target: { type: "string", description: "Session short ID or name." },
        },
        required: ["target"],
      },
      execute: (args) =>
        attempt("open session", async () => {
          const target = stringArg(args, "target");
          const { agent, handle } = await resolveAgent(runtime.paseo, target);
          let current = agent;
          let workspaceId = agent.workspaceId?.trim() || undefined;
          if (!workspaceId) {
            // The list snapshot may omit workspaceId; refresh before giving up.
            try {
              const refreshed = await handle.refresh();
              if (refreshed?.agent) {
                current = refreshed.agent;
                workspaceId = current.workspaceId?.trim() || undefined;
              }
              if (!workspaceId && typeof handle.workspaceId === "string" && handle.workspaceId.trim()) {
                workspaceId = handle.workspaceId.trim();
              }
            } catch {
              // Fall through to the actionable error below.
            }
          }
          if (!workspaceId) {
            throw new Error(
              `session ${collapse(current.title) || "(untitled)"} (${shortId(current.id)}) has no workspace, so it cannot be opened in the Paseo UI. Use paseo_list_sessions to pick a session in a workspace`,
            );
          }
          const serverId = serverIdOf(current) ?? serverIdOf(agent);
          await sendCommand(runtime, {
            type: "openAgent",
            agentId: current.id,
            workspaceId,
            ...(serverId ? { serverId } : {}),
          });
          return `Opened session ${collapse(current.title) || "(untitled)"} (${shortId(current.id)}).`;
        }),
    },
    {
      name: "paseo_open_workspace",
      description:
        "Open and focus a Paseo workspace in the Paseo UI. Resolve the workspace by ID, prefix, name, or cwd.",
      parameters: {
        type: "object",
        properties: {
          target: { type: "string", description: "Workspace ID, prefix, name, or cwd." },
        },
        required: ["target"],
      },
      execute: (args) =>
        attempt("open workspace", async () => {
          const workspace = await resolveWorkspace(runtime.paseo, stringArg(args, "target"));
          const serverId = serverIdOf(workspace);
          await sendCommand(runtime, {
            type: "openWorkspace",
            workspaceId: workspace.id,
            ...(serverId ? { serverId } : {}),
          });
          return `Opened workspace ${displayWorkspaceName(workspace)} (${shortId(workspace.id)}).`;
        }),
    },
    {
      name: "paseo_open_terminal",
      description:
        "Open and focus a terminal in the Paseo UI. Give a workspace target and, when the workspace has more than one terminal, a terminal ID or name.",
      parameters: {
        type: "object",
        properties: {
          target: { type: "string", description: "Workspace ID, prefix, name, or cwd." },
          terminal: { type: "string", description: "Optional terminal ID or name." },
        },
        required: ["target"],
      },
      execute: (args) =>
        attempt("open terminal", async () => {
          const workspace = await resolveWorkspace(runtime.paseo, stringArg(args, "target"));
          const terminal = await resolveTerminal(
            runtime.paseo,
            workspace,
            stringArg(args, "terminal"),
          );
          const serverId = serverIdOf(terminal) ?? serverIdOf(workspace);
          await sendCommand(runtime, {
            type: "openTerminal",
            workspaceId: workspace.id,
            terminalId: terminal.id,
            ...(serverId ? { serverId } : {}),
          });
          return `Opened terminal ${displayTerminalName(terminal)} (${shortId(terminal.id)}) in workspace ${displayWorkspaceName(workspace)}.`;
        }),
    },
    {
      name: "paseo_open_panel",
      description:
        "Open a panel in a workspace in the Paseo UI. Built-in panels use qualified IDs such as paseo/file; plugin panels use their bare ID. Params must be flat string or number values.",
      parameters: {
        type: "object",
        properties: {
          workspace: { type: "string", description: "Workspace ID, prefix, name, or cwd." },
          panelId: { type: "string", description: "Panel ID, for example paseo/file or a plugin panel ID." },
          params: {
            type: "object",
            description: "Optional flat panel params with string or number values.",
            additionalProperties: { type: ["string", "number"] },
          },
        },
        required: ["workspace", "panelId"],
      },
      execute: (args) =>
        attempt("open panel", async () => {
          const workspace = await resolveWorkspace(runtime.paseo, stringArg(args, "workspace"));
          const panelId = stringArg(args, "panelId").trim();
          if (!panelId) throw new Error("panelId is empty");
          const params = validatePanelParams(args.params);
          const serverId = serverIdOf(workspace);
          await sendCommand(runtime, {
            type: "openPanel",
            workspaceId: workspace.id,
            panelId,
            ...(params ? { params } : {}),
            ...(serverId ? { serverId } : {}),
          });
          return `Opened panel ${panelId} in workspace ${displayWorkspaceName(workspace)}.`;
        }),
    },
    {
      name: "paseo_open_screen",
      description:
        "Open a registered Paseo screen by screenId. This plugin's screen is 'voice'. Params, when given, must be string values.",
      parameters: {
        type: "object",
        properties: {
          screenId: { type: "string", description: "Screen ID to open." },
          params: {
            type: "object",
            description: "Optional screen params with string values.",
            additionalProperties: { type: "string" },
          },
        },
        required: ["screenId"],
      },
      execute: (args) =>
        attempt("open screen", async () => {
          const screenId = stringArg(args, "screenId").trim();
          if (!screenId) throw new Error("screenId is empty");
          const params = validateStringParams(args.params, "screen");
          await sendCommand(runtime, {
            type: "openScreen",
            screenId,
            ...(params ? { params } : {}),
          });
          return `Opened screen ${screenId}.`;
        }),
    },
    {
      name: "paseo_open_settings",
      description:
        "Open a plugin's settings by settings ID. This plugin's settings ID is 'duplex'.",
      parameters: {
        type: "object",
        properties: {
          screenId: { type: "string", description: "Settings ID to open, for example duplex." },
        },
        required: ["screenId"],
      },
      execute: (args) =>
        attempt("open settings", async () => {
          const screenId = stringArg(args, "screenId").trim();
          if (!screenId) throw new Error("screenId is empty");
          await sendCommand(runtime, { type: "openSettings", screenId });
          return `Opened settings ${screenId}.`;
        }),
    },
  ];
}
