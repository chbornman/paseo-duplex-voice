import { describe, expect, it, vi } from "vitest";
import type { NavigationCommand } from "../../shared/voice";
import { navigationTools } from "./navigation";
import type { DuplexTool, ToolRuntime } from "./types";

interface FakeWorkspace {
  id: string;
  name: string;
  title: string | null;
  workspaceDirectory: string;
  projectRootPath: string;
  status: string;
  archivingAt: string | null;
}

interface FakeTerminal {
  id: string;
  workspaceId: string;
  cwd: string;
  name: string;
  title?: string;
}

interface FakeAgent {
  id: string;
  title: string;
  cwd: string;
  status: string;
  updatedAt: string;
  archivedAt: string | null;
  background: boolean;
  workspaceId?: string;
}

const defaultWorkspaces: FakeWorkspace[] = [
  {
    id: "ws-alpha-1234",
    name: "Alpha Project",
    title: null,
    workspaceDirectory: "/home/caleb/projects/alpha",
    projectRootPath: "/home/caleb/projects/alpha",
    status: "running",
    archivingAt: null,
  },
  {
    id: "ws-beta-5678",
    name: "Beta Project",
    title: null,
    workspaceDirectory: "/home/caleb/projects/beta",
    projectRootPath: "/home/caleb/projects/beta",
    status: "done",
    archivingAt: null,
  },
  {
    id: "ws-alpha-9999",
    name: "Alpha Two",
    title: null,
    workspaceDirectory: "/home/caleb/projects/alpha-two",
    projectRootPath: "/home/caleb/projects/alpha-two",
    status: "waiting",
    archivingAt: null,
  },
  {
    id: "ws-old-1111",
    name: "Old Project",
    title: null,
    workspaceDirectory: "/home/caleb/projects/old",
    projectRootPath: "/home/caleb/projects/old",
    status: "done",
    archivingAt: "2026-01-01T00:00:00Z",
  },
];

const defaultTerminals: FakeTerminal[] = [
  {
    id: "term-alpha-1",
    workspaceId: "ws-alpha-1234",
    cwd: "/home/caleb/projects/alpha",
    name: "shell",
    title: "main shell",
  },
  {
    id: "term-alpha-2",
    workspaceId: "ws-alpha-1234",
    cwd: "/home/caleb/projects/alpha",
    name: "shell",
    title: "tests",
  },
  {
    id: "term-beta-1",
    workspaceId: "ws-beta-5678",
    cwd: "/home/caleb/projects/beta",
    name: "shell",
  },
];

const defaultAgents: FakeAgent[] = [
  {
    id: "agent-1111aaaa",
    title: "Fix login",
    cwd: "/home/caleb/projects/alpha",
    status: "running",
    updatedAt: "2026-01-02T00:00:00Z",
    archivedAt: null,
    background: false,
    workspaceId: "ws-alpha-1234",
  },
  {
    // List snapshot omits workspaceId; refresh supplies it.
    id: "agent-2222bbbb",
    title: "Fix login bug",
    cwd: "/home/caleb/projects/beta",
    status: "running",
    updatedAt: "2026-01-01T00:00:00Z",
    archivedAt: null,
    background: false,
  },
  {
    id: "agent-3333cccc",
    title: "No workspace",
    cwd: "/home/caleb",
    status: "idle",
    updatedAt: "2025-12-31T00:00:00Z",
    archivedAt: null,
    background: false,
  },
];

interface FakeRuntime {
  runtime: ToolRuntime;
  sent: NavigationCommand[];
  refreshCalls: string[];
}

function makeRuntime(options: {
  workspaces?: FakeWorkspace[];
  terminals?: FakeTerminal[];
  agents?: FakeAgent[];
  sendError?: Error;
} = {}): FakeRuntime {
  const workspaces = options.workspaces ?? defaultWorkspaces;
  const terminals = options.terminals ?? defaultTerminals;
  const agents = options.agents ?? defaultAgents;
  const sent: NavigationCommand[] = [];
  const refreshCalls: string[] = [];

  const navigation = {
    send: vi.fn(async (command: NavigationCommand) => {
      if (options.sendError) throw options.sendError;
      sent.push(command);
    }),
  };

  const paseo = {
    agents: {
      list: vi.fn(async () => ({
        entries: agents.map((agent) => ({ agent })),
        pageInfo: {},
      })),
      ref: (agent: FakeAgent) => ({
        workspaceId: null,
        refresh: vi.fn(async () => {
          refreshCalls.push(agent.id);
          const refreshed =
            agent.id === "agent-2222bbbb" ? { ...agent, workspaceId: "ws-beta-5678" } : agent;
          return { agent: refreshed };
        }),
      }),
    },
    workspaces: {
      list: vi.fn(async () => ({ entries: workspaces })),
    },
    terminals: {
      list: vi.fn(async (opts?: { workspaceId?: string }) => ({
        entries: opts?.workspaceId
          ? terminals.filter((terminal) => terminal.workspaceId === opts.workspaceId)
          : terminals,
      })),
    },
  };

  const runtime = {
    paseo,
    navigation,
    confirmations: {},
    remember: vi.fn(),
    forget: vi.fn(),
    createWatch: vi.fn(),
    cancelWatch: vi.fn(),
    memory: vi.fn(() => []),
    broadcastState: vi.fn(),
  } as unknown as ToolRuntime;

  return { runtime, sent, refreshCalls };
}

function tool(runtime: ToolRuntime, name: string): DuplexTool {
  const found = navigationTools(runtime).find((entry) => entry.name === name);
  if (!found) throw new Error(`tool ${name} not registered`);
  return found;
}

describe("navigationTools", () => {
  it("registers the eight navigation tools", () => {
    expect(navigationTools(makeRuntime().runtime).map((entry) => entry.name)).toEqual([
      "paseo_list_workspaces",
      "paseo_list_terminals",
      "paseo_open_session",
      "paseo_open_workspace",
      "paseo_open_terminal",
      "paseo_open_panel",
      "paseo_open_screen",
      "paseo_open_settings",
    ]);
  });

  it("lists active workspaces compactly and clips at 20", async () => {
    const { runtime } = makeRuntime();
    const output = await tool(runtime, "paseo_list_workspaces").execute({});
    expect(output).toContain("3 active Paseo workspace(s):");
    expect(output).toContain(
      "- ws-alpha-1234 | Alpha Project | status=running | cwd=/home/caleb/projects/alpha",
    );
    expect(output).not.toContain("ws-old-1111");

    const many = Array.from({ length: 22 }, (_, index) => ({
      id: `ws-${String(index + 1).padStart(2, "0")}`,
      name: `Workspace ${index + 1}`,
      title: null,
      workspaceDirectory: `/tmp/ws-${index + 1}`,
      projectRootPath: `/tmp/ws-${index + 1}`,
      status: "done",
      archivingAt: null,
    }));
    const clipped = await tool(makeRuntime({ workspaces: many }).runtime, "paseo_list_workspaces").execute(
      {},
    );
    expect(clipped.split("\n").filter((line) => line.startsWith("- "))).toHaveLength(20);
    expect(clipped).toContain("... and 2 more.");
  });

  it("lists terminals, optionally scoped to a resolved workspace", async () => {
    const { runtime } = makeRuntime();
    const all = await tool(runtime, "paseo_list_terminals").execute({});
    expect(all).toContain("3 Paseo terminal(s):");
    expect(all).toContain("- term-alpha-1 | main shell | workspace=ws-alpha-1234");

    const scoped = await tool(runtime, "paseo_list_terminals").execute({ workspace: "Beta Project" });
    expect(scoped).toContain("1 terminal(s) in workspace Beta Project (ws-beta-5678):");
    expect(scoped).toContain("- term-beta-1 | shell | workspace=ws-beta-5678");
    expect(scoped).not.toContain("term-alpha");
  });

  it("opens a session by name and by ID prefix with its workspaceId", async () => {
    const { runtime, sent } = makeRuntime();
    const byName = await tool(runtime, "paseo_open_session").execute({ target: "Fix login" });
    expect(byName).toContain("Opened session Fix login");
    expect(sent).toEqual([
      { type: "openAgent", agentId: "agent-1111aaaa", workspaceId: "ws-alpha-1234" },
    ]);

    sent.length = 0;
    await tool(runtime, "paseo_open_session").execute({ target: "agent-1111" });
    expect(sent).toEqual([
      { type: "openAgent", agentId: "agent-1111aaaa", workspaceId: "ws-alpha-1234" },
    ]);
  });

  it("uses the refreshed agent when the list snapshot lacks workspaceId", async () => {
    const { runtime, sent, refreshCalls } = makeRuntime();
    const output = await tool(runtime, "paseo_open_session").execute({ target: "Fix login bug" });
    expect(refreshCalls).toEqual(["agent-2222bbbb"]);
    expect(sent).toEqual([
      { type: "openAgent", agentId: "agent-2222bbbb", workspaceId: "ws-beta-5678" },
    ]);
    expect(output).toContain("Opened session Fix login bug");
  });

  it("reports a session without a workspace without sending a command", async () => {
    const { runtime, sent } = makeRuntime();
    const output = await tool(runtime, "paseo_open_session").execute({ target: "No workspace" });
    expect(output).toContain("Could not open session");
    expect(output).toContain("has no workspace");
    expect(sent).toEqual([]);
  });

  it("opens a workspace by cwd or prefix and reports ambiguity and misses", async () => {
    const { runtime, sent } = makeRuntime();
    await tool(runtime, "paseo_open_workspace").execute({ target: "/home/caleb/projects/beta" });
    expect(sent).toEqual([{ type: "openWorkspace", workspaceId: "ws-beta-5678" }]);

    sent.length = 0;
    await tool(runtime, "paseo_open_workspace").execute({ target: "ws-alpha-1234" });
    expect(sent).toEqual([{ type: "openWorkspace", workspaceId: "ws-alpha-1234" }]);

    const ambiguous = await tool(runtime, "paseo_open_workspace").execute({ target: "Alpha" });
    expect(ambiguous).toContain("multiple workspaces match 'Alpha'");
    expect(ambiguous).toContain("Ask which one");
    expect(sent).toHaveLength(1);

    const missing = await tool(runtime, "paseo_open_workspace").execute({ target: "nonexistent" });
    expect(missing).toContain("no workspace matches 'nonexistent'");
    expect(missing).toContain("paseo_list_workspaces");
    expect(sent).toHaveLength(1);
  });

  it("opens a terminal by ID or title, and picks the only terminal when omitted", async () => {
    const { runtime, sent } = makeRuntime();
    await tool(runtime, "paseo_open_terminal").execute({
      target: "Alpha Project",
      terminal: "term-alpha-2",
    });
    expect(sent).toEqual([
      { type: "openTerminal", workspaceId: "ws-alpha-1234", terminalId: "term-alpha-2" },
    ]);

    sent.length = 0;
    await tool(runtime, "paseo_open_terminal").execute({
      target: "Alpha Project",
      terminal: "tests",
    });
    expect(sent).toEqual([
      { type: "openTerminal", workspaceId: "ws-alpha-1234", terminalId: "term-alpha-2" },
    ]);

    sent.length = 0;
    const only = await tool(runtime, "paseo_open_terminal").execute({ target: "Beta Project" });
    expect(only).toContain("Opened terminal shell");
    expect(sent).toEqual([
      { type: "openTerminal", workspaceId: "ws-beta-5678", terminalId: "term-beta-1" },
    ]);
  });

  it("asks which terminal when several match or none is named", async () => {
    const { runtime, sent } = makeRuntime();
    const ambiguousName = await tool(runtime, "paseo_open_terminal").execute({
      target: "Alpha Project",
      terminal: "shell",
    });
    expect(ambiguousName).toContain("multiple terminals match 'shell'");
    expect(sent).toEqual([]);

    const omitted = await tool(runtime, "paseo_open_terminal").execute({ target: "Alpha Project" });
    expect(omitted).toContain("multiple terminals in workspace Alpha Project");
    expect(sent).toEqual([]);
  });

  it("reports a workspace with no terminals when none is named", async () => {
    const { runtime, sent } = makeRuntime({ terminals: [defaultTerminals[2]] });
    const output = await tool(runtime, "paseo_open_terminal").execute({ target: "Alpha Project" });
    expect(output).toContain("has no terminals");
    expect(sent).toEqual([]);
  });

  it("opens a panel with flat string and number params", async () => {
    const { runtime, sent } = makeRuntime();
    const output = await tool(runtime, "paseo_open_panel").execute({
      workspace: "Beta Project",
      panelId: "paseo/file",
      params: { path: "/home/caleb/projects/beta/file.ts", lineStart: 12 },
    });
    expect(output).toContain("Opened panel paseo/file");
    expect(sent).toEqual([
      {
        type: "openPanel",
        workspaceId: "ws-beta-5678",
        panelId: "paseo/file",
        params: { path: "/home/caleb/projects/beta/file.ts", lineStart: 12 },
      },
    ]);
  });

  it("rejects non-flat panel params without sending a command", async () => {
    const { runtime, sent } = makeRuntime();
    const booleanParam = await tool(runtime, "paseo_open_panel").execute({
      workspace: "Beta Project",
      panelId: "paseo/file",
      params: { enabled: true },
    });
    expect(booleanParam).toContain("Could not open panel");
    expect(booleanParam).toContain("must be a string or number");

    const nested = await tool(runtime, "paseo_open_panel").execute({
      workspace: "Beta Project",
      panelId: "paseo/file",
      params: { nested: { path: "x" } },
    });
    expect(nested).toContain("must be a string or number");

    const arrayParams = await tool(runtime, "paseo_open_panel").execute({
      workspace: "Beta Project",
      panelId: "paseo/file",
      params: ["x"],
    });
    expect(arrayParams).toContain("flat object");
    expect(sent).toEqual([]);
  });

  it("opens a screen with string params and rejects number params", async () => {
    const { runtime, sent } = makeRuntime();
    await tool(runtime, "paseo_open_screen").execute({
      screenId: "voice",
      params: { eventId: "event-1" },
    });
    expect(sent).toEqual([
      { type: "openScreen", screenId: "voice", params: { eventId: "event-1" } },
    ]);

    const bad = await tool(runtime, "paseo_open_screen").execute({
      screenId: "voice",
      params: { count: 2 },
    });
    expect(bad).toContain("must be a string");
    expect(sent).toHaveLength(1);
  });

  it("opens settings by ID", async () => {
    const { runtime, sent } = makeRuntime();
    const output = await tool(runtime, "paseo_open_settings").execute({ screenId: "duplex" });
    expect(output).toBe("Opened settings duplex.");
    expect(sent).toEqual([{ type: "openSettings", screenId: "duplex" }]);
  });

  it("surfaces navigation.send failures as error text instead of throwing", async () => {
    const { runtime, sent } = makeRuntime({
      sendError: new Error("No connected Paseo client for navigation"),
    });
    const output = await tool(runtime, "paseo_open_workspace").execute({ target: "Beta Project" });
    expect(output).toContain("Could not open workspace");
    expect(output).toContain("No connected Paseo client for navigation");
    expect(sent).toEqual([]);

    const screen = await tool(runtime, "paseo_open_screen").execute({ screenId: "voice" });
    expect(screen).toContain("No connected Paseo client for navigation");
  });
});
