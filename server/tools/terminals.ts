import { MAX_TOOL_OUTPUT_CHARS } from "../../shared/voice";
import type { PaseoApi } from "../paseo-tools";
import { numberArg, stringArg, type DuplexTool, type ToolRuntime } from "./types";

type TerminalEntry = Awaited<ReturnType<PaseoApi["terminals"]["list"]>>["entries"][number];
type TerminalHandle = ReturnType<PaseoApi["terminals"]["ref"]>;
type WorkspaceEntry = Awaited<ReturnType<PaseoApi["workspaces"]["list"]>>["entries"][number];

const MAX_LIST_ENTRIES = 20;
const MAX_CAPTURE_LINES = 60;
const DEFAULT_CAPTURE_LINES = 20;

function clip(text: string, limit = MAX_TOOL_OUTPUT_CHARS): string {
  const value = String(text ?? "").trim();
  if (value.length <= limit) return value;
  return value.slice(0, limit - 3).trimEnd() + "...";
}

function shortId(id: string): string {
  return id.slice(0, 7);
}

function compact(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, "");
}

function cleanQuery(raw: unknown): string {
  return String(raw ?? "").trim().replace(/^["']|["']$/g, "");
}

function fail(context: string, error: unknown): never {
  const message = error instanceof Error ? error.message : String(error);
  throw new Error(`${context}: ${message}`);
}

function pickUnique<T>(
  matches: T[],
  query: string,
  kind: string,
  describe: (item: T) => string,
): T {
  if (matches.length === 1) return matches[0];
  if (matches.length > 1) {
    const choices = matches.slice(0, 5).map(describe).join("; ");
    throw new Error(
      `multiple ${kind} match '${query}': ${choices}. Ask which one or use the short ID`,
    );
  }
  throw new Error(`no ${kind} matches '${query}'`);
}

function terminalDisplayName(entry: TerminalEntry): string {
  return String(entry.title ?? entry.name ?? "(untitled)").split(/\s+/).join(" ") || "(untitled)";
}

function workspaceDisplayName(entry: WorkspaceEntry): string {
  return String(entry.title ?? entry.name ?? "(untitled)").split(/\s+/).join(" ") || "(untitled)";
}

function workspaceDirectory(entry: WorkspaceEntry): string {
  return String(entry.workspaceDirectory ?? entry.projectRootPath ?? "").trim();
}

function matchById(entries: Array<{ id: string }>, needle: string): Array<{ id: string }> {
  return entries.filter((entry) => {
    const id = entry.id.toLowerCase();
    return id === needle || shortId(id) === needle || (needle.length >= 4 && id.startsWith(needle));
  });
}

async function listWorkspaces(paseo: PaseoApi): Promise<WorkspaceEntry[]> {
  try {
    const result = await paseo.workspaces.list();
    return result.entries ?? [];
  } catch (error) {
    fail("could not list workspaces", error);
  }
}

async function resolveWorkspace(paseo: PaseoApi, target: string): Promise<WorkspaceEntry> {
  const query = cleanQuery(target);
  if (!query) throw new Error("workspace is empty");
  const workspaces = await listWorkspaces(paseo);
  const needle = query.toLowerCase();
  const compactNeedle = compact(query);

  let matches = matchById(workspaces, needle);
  if (matches.length === 0) {
    matches = workspaces.filter(
      (entry) =>
        compact(workspaceDisplayName(entry)) === compactNeedle ||
        compact(String(entry.name ?? "")) === compactNeedle,
    );
  }
  if (matches.length === 0) {
    matches = workspaces.filter((entry) =>
      workspaceDisplayName(entry).toLowerCase().includes(needle),
    );
  }
  if (matches.length === 0 && compactNeedle) {
    matches = workspaces.filter((entry) => compact(workspaceDisplayName(entry)).includes(compactNeedle));
  }
  if (matches.length === 0) {
    const normalized = query.replace(/\/+$/, "");
    matches = workspaces.filter((entry) => {
      const directory = workspaceDirectory(entry).replace(/\/+$/, "");
      return directory === normalized || directory === normalized.replace(/^~\//, "");
    });
  }
  if (matches.length === 0) {
    const base = query.replace(/\/+$/, "").split("/").pop() ?? "";
    if (base && base !== query) {
      matches = workspaces.filter(
        (entry) => workspaceDirectory(entry).replace(/\/+$/, "").split("/").pop() === base,
      );
    }
  }
  return pickUnique(
    matches as WorkspaceEntry[],
    query,
    "workspace",
    (entry) => `${shortId(entry.id)} (${workspaceDisplayName(entry).slice(0, 40)})`,
  );
}

async function listTerminals(
  paseo: PaseoApi,
  options?: { workspaceId?: string },
): Promise<TerminalEntry[]> {
  try {
    const result = await paseo.terminals.list(options);
    return result.entries ?? [];
  } catch (error) {
    fail("could not list terminals", error);
  }
}

async function resolveTerminal(paseo: PaseoApi, target: string): Promise<TerminalEntry> {
  const query = cleanQuery(target);
  if (!query) throw new Error("terminal is empty");
  const terminals = await listTerminals(paseo);
  const needle = query.toLowerCase();
  const compactNeedle = compact(query);

  let matches = matchById(terminals, needle);
  if (matches.length === 0) {
    matches = terminals.filter(
      (entry) =>
        compact(terminalDisplayName(entry)) === compactNeedle ||
        compact(String(entry.name ?? "")) === compactNeedle,
    );
  }
  if (matches.length === 0) {
    matches = terminals.filter((entry) => terminalDisplayName(entry).toLowerCase().includes(needle));
  }
  if (matches.length === 0 && compactNeedle) {
    matches = terminals.filter((entry) => compact(terminalDisplayName(entry)).includes(compactNeedle));
  }
  if (matches.length === 0) {
    const words = needle.split(/\s+/).filter(Boolean);
    if (words.length > 0) {
      matches = terminals.filter((entry) =>
        words.every((word) => terminalDisplayName(entry).toLowerCase().includes(word)),
      );
    }
  }
  return pickUnique(
    matches as TerminalEntry[],
    query,
    "terminal",
    (entry) => `${shortId(entry.id)} (${terminalDisplayName(entry).slice(0, 40)})`,
  );
}

function terminalHandle(paseo: PaseoApi, entry: TerminalEntry): TerminalHandle {
  return paseo.terminals.ref(entry);
}

function pendingResult(pending: { id: string; summary: string }): string {
  return (
    `Pending action ${pending.id}: ${pending.summary} ` +
    `Read this summary back to the user and call voice_confirm_action with actionId ${pending.id} ` +
    `only after they say yes.`
  );
}

function stringArrayArg(args: Record<string, unknown>, name: string): string[] {
  const value = args[name];
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new Error(`'${name}' must be an array of strings`);
  for (const item of value) {
    if (typeof item !== "string") throw new Error(`'${name}' must be an array of strings`);
  }
  return value;
}

function quoteArg(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function formatCommand(command: string, args: string[]): string {
  return [command, ...args].map(quoteArg).join(" ");
}

const ANSI_PATTERN = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b[@-_]|\r/g;

function stripAnsi(text: string): string {
  return text.replace(ANSI_PATTERN, "");
}

export function terminalTools(runtime: ToolRuntime): DuplexTool[] {
  const { paseo, confirmations } = runtime;

  async function createTerminalInWorkspace(input: {
    workspaceId: string;
    cwd?: string;
    name?: string;
    command?: string;
    args?: string[];
  }): Promise<string> {
    let handle: TerminalHandle;
    try {
      handle = await paseo.terminals.create({
        workspaceId: input.workspaceId,
        ...(input.cwd ? { cwd: input.cwd } : {}),
        ...(input.name ? { name: input.name } : {}),
        ...(input.command ? { command: input.command } : {}),
        ...(input.args && input.args.length > 0 ? { args: [...input.args] } : {}),
      });
    } catch (error) {
      fail("could not create terminal", error);
    }
    const current = handle.current();
    const name = current ? terminalDisplayName(current) : input.name ?? input.command ?? "shell";
    return `Created terminal ${name} (${shortId(handle.id)}) in workspace ${shortId(input.workspaceId)}.`;
  }

  return [
    {
      name: "paseo_terminal_list",
      description:
        "List Paseo terminals, optionally scoped to one workspace. Returns short ID, name, working directory and workspace ID. Read-only.",
      parameters: {
        type: "object",
        properties: {
          workspace: {
            type: "string",
            description: "Optional workspace ID, prefix, name, or working directory to scope the list.",
          },
        },
      },
      execute: async (args) => {
        const workspaceQuery = stringArg(args, "workspace").trim();
        let scope: { workspaceId?: string } | undefined;
        let header = "Paseo terminal(s)";
        if (workspaceQuery) {
          const workspace = await resolveWorkspace(paseo, workspaceQuery);
          scope = { workspaceId: workspace.id };
          header = `Terminal(s) in ${workspaceDisplayName(workspace)} (${shortId(workspace.id)})`;
        }
        const terminals = await listTerminals(paseo, scope);
        if (terminals.length === 0) {
          return workspaceQuery ? `No terminals in that workspace.` : "No Paseo terminals.";
        }
        const lines = [`${terminals.length} ${header.toLowerCase()}:`];
        for (const entry of terminals.slice(0, MAX_LIST_ENTRIES)) {
          lines.push(
            `- ${shortId(entry.id)} | ${terminalDisplayName(entry)} | cwd=${entry.cwd} | workspace=${entry.workspaceId}`,
          );
        }
        if (terminals.length > MAX_LIST_ENTRIES) {
          lines.push(`... and ${terminals.length - MAX_LIST_ENTRIES} more.`);
        }
        return clip(lines.join("\n"));
      },
    },
    {
      name: "paseo_terminal_capture",
      description:
        "Read the last lines of a Paseo terminal's output. Read-only: this never types input into the terminal.",
      parameters: {
        type: "object",
        properties: {
          terminal: {
            type: "string",
            description: "Terminal short ID, prefix, name, or title.",
          },
          lines: {
            type: "integer",
            description: "Number of last lines to return, 1 to 60. Default 20.",
          },
        },
        required: ["terminal"],
      },
      execute: async (args) => {
        const entry = await resolveTerminal(paseo, stringArg(args, "terminal"));
        const requested = numberArg(args, "lines", DEFAULT_CAPTURE_LINES);
        const count = Math.max(1, Math.min(Number.isFinite(requested) ? Math.trunc(requested) : DEFAULT_CAPTURE_LINES, MAX_CAPTURE_LINES));
        let captured: Awaited<ReturnType<TerminalHandle["capture"]>>;
        try {
          captured = await terminalHandle(paseo, entry).capture({ stripAnsi: true });
        } catch (error) {
          fail(`could not capture terminal ${shortId(entry.id)}`, error);
        }
        const allLines = Array.isArray(captured?.lines) ? captured.lines : [];
        const shown = allLines.slice(-count).map((line) => stripAnsi(String(line)));
        const total = typeof captured?.totalLines === "number" ? captured.totalLines : allLines.length;
        const header = `Terminal ${terminalDisplayName(entry)} (${shortId(entry.id)}):`;
        if (shown.length === 0 || shown.every((line) => line.trim() === "")) {
          return `${header} No output yet.`;
        }
        const body = shown.join("\n");
        return clip(`${header}\n${body}`);
      },
    },
    {
      name: "paseo_terminal_create",
      description:
        "Create a Paseo terminal in a workspace. A plain terminal opens the default shell directly. Supplying a command or args runs that command, so it requires spoken confirmation with a read-back of the exact command and args. Command and args are passed separately, never as a concatenated shell string.",
      parameters: {
        type: "object",
        properties: {
          workspace: {
            type: "string",
            description: "Workspace ID, prefix, name, or working directory.",
          },
          name: { type: "string", description: "Optional terminal name." },
          cwd: {
            type: "string",
            description: "Optional working directory inside the workspace. Defaults to the workspace directory.",
          },
          command: {
            type: "string",
            description: "Optional program to run. Requires confirmation. Passed separately from args.",
          },
          args: {
            type: "array",
            items: { type: "string" },
            description: "Optional arguments for command, passed as a separate array. Requires confirmation when non-empty.",
          },
        },
        required: ["workspace"],
      },
      execute: async (args) => {
        const workspace = await resolveWorkspace(paseo, stringArg(args, "workspace"));
        const name = stringArg(args, "name").trim().slice(0, 120) || undefined;
        const cwd = stringArg(args, "cwd").trim() || undefined;
        const command = stringArg(args, "command").trim() || undefined;
        const commandArgs = stringArrayArg(args, "args");
        if (command && command.includes("\0")) throw new Error("command contains a NUL character");
        for (const arg of commandArgs) {
          if (arg.includes("\0")) throw new Error("args must not contain NUL characters");
        }
        const runsCommand = Boolean(command) || commandArgs.length > 0;
        if (!runsCommand) {
          return await createTerminalInWorkspace({
            workspaceId: workspace.id,
            ...(cwd ? { cwd } : {}),
            ...(name ? { name } : {}),
          });
        }
        const commandText = command ? formatCommand(command, commandArgs) : "(default shell)";
        const summary =
          `Create terminal in workspace ${workspaceDisplayName(workspace)} (${shortId(workspace.id)})` +
          (name ? ` named '${name}'` : "") +
          (cwd ? ` in ${cwd}` : "") +
          ` running command: ${commandText}`;
        const pending = confirmations.request({
          summary,
          run: async () => {
            const verified = await resolveWorkspace(paseo, workspace.id);
            return await createTerminalInWorkspace({
              workspaceId: verified.id,
              ...(cwd ? { cwd } : {}),
              ...(name ? { name } : {}),
              ...(command ? { command } : {}),
              ...(commandArgs.length > 0 ? { args: commandArgs } : {}),
            });
          },
        });
        return pendingResult(pending);
      },
    },
    {
      name: "paseo_terminal_rename",
      description:
        "Rename a Paseo terminal. Low-risk state change: executes directly and announces the new name.",
      parameters: {
        type: "object",
        properties: {
          terminal: {
            type: "string",
            description: "Terminal short ID, prefix, name, or title.",
          },
          name: { type: "string", description: "New terminal name." },
        },
        required: ["terminal", "name"],
      },
      execute: async (args) => {
        const name = stringArg(args, "name").trim().slice(0, 120);
        if (!name) throw new Error("terminal name is empty");
        const entry = await resolveTerminal(paseo, stringArg(args, "terminal"));
        const previousName = terminalDisplayName(entry);
        try {
          await terminalHandle(paseo, entry).rename(name);
        } catch (error) {
          fail(`could not rename terminal ${shortId(entry.id)}`, error);
        }
        return `Renamed terminal ${previousName} (${shortId(entry.id)}) to '${name}'.`;
      },
    },
    {
      name: "paseo_terminal_kill",
      description:
        "Kill a Paseo terminal. Destructive: requires spoken confirmation with a read-back of the terminal ID, name and workspace before it runs.",
      parameters: {
        type: "object",
        properties: {
          terminal: {
            type: "string",
            description: "Terminal short ID, prefix, name, or title.",
          },
        },
        required: ["terminal"],
      },
      execute: async (args) => {
        const entry = await resolveTerminal(paseo, stringArg(args, "terminal"));
        let workspaceLabel = entry.workspaceId;
        try {
          const workspace = await resolveWorkspace(paseo, entry.workspaceId);
          workspaceLabel = `${workspaceDisplayName(workspace)} (${workspace.id})`;
        } catch {
          // The full workspace ID in the summary is enough when the workspace lookup fails.
        }
        const summary =
          `Kill terminal '${terminalDisplayName(entry)}' (id ${shortId(entry.id)}, full id ${entry.id}) ` +
          `in workspace ${workspaceLabel} (cwd ${entry.cwd})`;
        const pending = confirmations.request({
          summary,
          run: async () => {
            const verified = await resolveTerminal(paseo, entry.id);
            try {
              await terminalHandle(paseo, verified).kill();
            } catch (error) {
              fail(`could not kill terminal ${shortId(verified.id)}`, error);
            }
            return `Killed terminal ${terminalDisplayName(verified)} (${shortId(verified.id)}).`;
          },
        });
        return pendingResult(pending);
      },
    },
  ];
}
