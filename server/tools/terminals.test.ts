import { describe, expect, it } from "vitest";
import { ConfirmationManager } from "../confirmations";
import type { PaseoApi } from "../paseo-tools";
import type { ToolRuntime } from "./types";
import { terminalTools } from "./terminals";

interface FakeTerminal {
  id: string;
  workspaceId: string;
  cwd: string;
  name: string;
  title?: string;
}

interface FakeWorkspace {
  id: string;
  name: string;
  title?: string;
  workspaceDirectory: string;
}

interface RecordedCreate {
  workspaceId: string;
  cwd?: string;
  name?: string;
  command?: string;
  args?: string[];
}

interface FakeState {
  workspaces: FakeWorkspace[];
  terminals: FakeTerminal[];
  captureLines: Map<string, string[]>;
  captureCalls: Array<{ terminalId: string; options: unknown }>;
  createCalls: RecordedCreate[];
  killed: string[];
  renamed: Array<{ terminalId: string; name: string }>;
  writes: Array<{ terminalId: string; data: string }>;
  sendKeys: Array<{ terminalId: string; keys: readonly string[] }>;
  listError?: Error;
  createError?: Error;
  captureError?: Error;
}

function makeFake(overrides: Partial<FakeState> = {}): { paseo: PaseoApi; state: FakeState } {
  const state: FakeState = {
    workspaces: [
      { id: "ws-alpha-1111", name: "alpha", workspaceDirectory: "/home/caleb/projects/alpha" },
      { id: "ws-beta-2222", name: "beta", workspaceDirectory: "/home/caleb/projects/beta" },
      { id: "ws-alpha-two-3333", name: "alpha", workspaceDirectory: "/home/caleb/projects/alpha-two" },
    ],
    terminals: [
      { id: "term-build-aaaa", workspaceId: "ws-alpha-1111", cwd: "/home/caleb/projects/alpha", name: "build", title: "build" },
      { id: "term-shell-bbbb", workspaceId: "ws-alpha-1111", cwd: "/home/caleb/projects/alpha", name: "shell" },
      { id: "term-dev-cccc", workspaceId: "ws-beta-2222", cwd: "/home/caleb/projects/beta", name: "dev", title: "Dev Server" },
    ],
    captureLines: new Map([
      ["term-build-aaaa", ["line 1", "line 2", "line 3"]],
      ["term-shell-bbbb", []],
      ["term-dev-cccc", ["\u001b[32mok\u001b[0m ready"]],
    ]),
    captureCalls: [],
    createCalls: [],
    killed: [],
    renamed: [],
    writes: [],
    sendKeys: [],
    ...overrides,
  };

  const handleFor = (terminal: FakeTerminal) => ({
    id: terminal.id,
    current: () => state.terminals.find((item) => item.id === terminal.id) ?? null,
    refresh: async () => state.terminals.find((item) => item.id === terminal.id) ?? null,
    write: (data: string) => {
      state.writes.push({ terminalId: terminal.id, data });
      return data.length;
    },
    sendKeys: (keys: readonly string[]) => {
      state.sendKeys.push({ terminalId: terminal.id, keys });
      return keys.join("").length;
    },
    capture: async (options?: unknown) => {
      state.captureCalls.push({ terminalId: terminal.id, options });
      if (state.captureError) throw state.captureError;
      const lines = state.captureLines.get(terminal.id) ?? [];
      return { terminalId: terminal.id, lines, totalLines: lines.length, requestId: "req-1" };
    },
    kill: async () => {
      state.killed.push(terminal.id);
      state.terminals = state.terminals.filter((item) => item.id !== terminal.id);
    },
    rename: async (name: string) => {
      state.renamed.push({ terminalId: terminal.id, name });
      const entry = state.terminals.find((item) => item.id === terminal.id);
      if (entry) {
        entry.name = name;
        entry.title = name;
      }
    },
    subscribe: () => ({ ready: Promise.resolve(), release: () => undefined }),
  });

  const paseo = {
    workspaces: {
      list: async () => ({ entries: state.workspaces, requestId: "req-1" }),
    },
    terminals: {
      list: async (options?: { workspaceId?: string }) => {
        if (state.listError) throw state.listError;
        const entries = options?.workspaceId
          ? state.terminals.filter((item) => item.workspaceId === options.workspaceId)
          : [...state.terminals];
        return { entries, requestId: "req-1" };
      },
      create: async (options: RecordedCreate) => {
        if (state.createError) throw state.createError;
        state.createCalls.push({ ...options });
        const created: FakeTerminal = {
          id: `term-created-${state.createCalls.length}`,
          workspaceId: options.workspaceId,
          cwd: options.cwd ?? "/home/caleb/projects/alpha",
          name: options.name ?? options.command ?? "shell",
        };
        state.terminals.push(created);
        return handleFor(created);
      },
      ref: (terminal: string | FakeTerminal) => handleFor(typeof terminal === "string" ? state.terminals.find((item) => item.id === terminal) ?? { id: terminal, workspaceId: "", cwd: "", name: "" } : terminal),
    },
  } as unknown as PaseoApi;

  return { paseo, state };
}

function makeRuntime(paseo: PaseoApi, confirmations = new ConfirmationManager()) {
  const runtime = { paseo, confirmations } as unknown as ToolRuntime;
  const tools = new Map(terminalTools(runtime).map((tool) => [tool.name, tool]));
  return { runtime, confirmations, tools };
}

async function call(tools: Map<string, { execute: (args: Record<string, unknown>) => Promise<string> }>, name: string, args: Record<string, unknown>) {
  const tool = tools.get(name);
  if (!tool) throw new Error(`missing tool ${name}`);
  return tool.execute(args);
}

function pendingId(confirmations: ConfirmationManager): string {
  const pending = confirmations.list();
  expect(pending).toHaveLength(1);
  return pending[0]!.id;
}

describe("paseo_terminal_list", () => {
  it("lists terminals compactly with id, name, cwd and workspace", async () => {
    const { paseo } = makeFake();
    const { tools } = makeRuntime(paseo);
    const output = await call(tools, "paseo_terminal_list", {});
    expect(output).toContain("term-bu");
    expect(output).toContain("build");
    expect(output).toContain("cwd=/home/caleb/projects/alpha");
    expect(output).toContain("workspace=ws-alpha-1111");
  });

  it("scopes the list by workspace name and by cwd", async () => {
    const { paseo } = makeFake();
    const { tools } = makeRuntime(paseo);
    const byName = await call(tools, "paseo_terminal_list", { workspace: "beta" });
    expect(byName).toContain("Dev Server");
    expect(byName).not.toContain("term-bu");

    const byCwd = await call(tools, "paseo_terminal_list", { workspace: "/home/caleb/projects/beta" });
    expect(byCwd).toContain("term-de");
  });

  it("rejects an ambiguous workspace and an unknown workspace", async () => {
    const { paseo } = makeFake();
    const { tools } = makeRuntime(paseo);
    await expect(call(tools, "paseo_terminal_list", { workspace: "alpha" })).rejects.toThrow(/multiple workspace/);
    await expect(call(tools, "paseo_terminal_list", { workspace: "nope" })).rejects.toThrow(/no workspace matches 'nope'/);
  });

  it("clips the list to 20 entries with a more notice", async () => {
    const terminals = Array.from({ length: 25 }, (_, index) => ({
      id: `term-${String(index).padStart(4, "0")}`,
      workspaceId: "ws-alpha-1111",
      cwd: "/home/caleb/projects/alpha",
      name: `t${index}`,
    }));
    const { paseo } = makeFake({ terminals });
    const { tools } = makeRuntime(paseo);
    const output = await call(tools, "paseo_terminal_list", {});
    expect(output.split("\n").filter((line) => line.startsWith("- "))).toHaveLength(20);
    expect(output).toContain("and 5 more");
  });

  it("surfaces host feature errors from the terminal list", async () => {
    const { paseo } = makeFake({ listError: new Error("Update the host to use workspace terminals") });
    const { tools } = makeRuntime(paseo);
    await expect(call(tools, "paseo_terminal_list", {})).rejects.toThrow(/Update the host/);
  });
});

describe("paseo_terminal_capture", () => {
  it("resolves by prefix, name and title and requests stripped ANSI", async () => {
    const { paseo, state } = makeFake();
    const { tools } = makeRuntime(paseo);
    const byPrefix = await call(tools, "paseo_terminal_capture", { terminal: "term-bu", lines: 2 });
    expect(byPrefix).toContain("line 2");
    expect(byPrefix).toContain("line 3");
    expect(byPrefix).not.toContain("line 1");

    const byTitle = await call(tools, "paseo_terminal_capture", { terminal: "Dev Server" });
    expect(byTitle).toContain("ok ready");
    expect(byTitle).not.toContain("\u001b");
    expect(state.captureCalls.at(-1)).toEqual({ terminalId: "term-dev-cccc", options: { stripAnsi: true } });
  });

  it("reports no output when the terminal is empty", async () => {
    const { paseo } = makeFake();
    const { tools } = makeRuntime(paseo);
    const output = await call(tools, "paseo_terminal_capture", { terminal: "shell" });
    expect(output).toContain("No output yet");
  });

  it("clips long output to 3000 characters", async () => {
    const { paseo } = makeFake({
      captureLines: new Map([["term-build-aaaa", Array.from({ length: 100 }, () => "x".repeat(100))]]),
    });
    const { tools } = makeRuntime(paseo);
    const output = await call(tools, "paseo_terminal_capture", { terminal: "build", lines: 60 });
    expect(output.length).toBeLessThanOrEqual(3000);
  });

  it("rejects ambiguous and unknown terminals", async () => {
    const { paseo } = makeFake({
      terminals: [
        { id: "term-one-1111", workspaceId: "ws-alpha-1111", cwd: "/a", name: "build" },
        { id: "term-two-2222", workspaceId: "ws-alpha-1111", cwd: "/a", name: "build" },
      ],
    });
    const { tools } = makeRuntime(paseo);
    await expect(call(tools, "paseo_terminal_capture", { terminal: "build" })).rejects.toThrow(/multiple terminal/);
    await expect(call(tools, "paseo_terminal_capture", { terminal: "missing" })).rejects.toThrow(/no terminal matches/);
  });

  it("surfaces capture errors", async () => {
    const { paseo } = makeFake({ captureError: new Error("permission denied: daemon.read") });
    const { tools } = makeRuntime(paseo);
    await expect(call(tools, "paseo_terminal_capture", { terminal: "build" })).rejects.toThrow(/permission denied/);
  });
});

describe("paseo_terminal_create", () => {
  it("creates a plain default shell terminal directly", async () => {
    const { paseo, state } = makeFake();
    const { tools, confirmations } = makeRuntime(paseo);
    const output = await call(tools, "paseo_terminal_create", { workspace: "beta", name: "scratch" });
    expect(output).toContain("Created terminal scratch");
    expect(state.createCalls).toEqual([{ workspaceId: "ws-beta-2222", name: "scratch" }]);
    expect(confirmations.list()).toEqual([]);
  });

  it("requires confirmation for a command and passes command and args separately", async () => {
    const { paseo, state } = makeFake();
    const { tools, confirmations } = makeRuntime(paseo);
    const output = await call(tools, "paseo_terminal_create", {
      workspace: "beta",
      name: "tests",
      command: "npm",
      args: ["test", "--watch"],
    });
    expect(state.createCalls).toEqual([]);
    expect(output).toContain("Pending action");
    expect(output).toContain("'npm' 'test' '--watch'");
    expect(output).toContain("beta");

    const id = pendingId(confirmations);
    const result = await confirmations.confirm(id, "yes");
    expect(result).toContain("Created terminal");
    expect(state.createCalls).toEqual([
      { workspaceId: "ws-beta-2222", name: "tests", command: "npm", args: ["test", "--watch"] },
    ]);
  });

  it("requires confirmation for args without a command and does not run on cancel", async () => {
    const { paseo, state } = makeFake();
    const { tools, confirmations } = makeRuntime(paseo);
    await call(tools, "paseo_terminal_create", { workspace: "beta", args: ["--help"] });
    expect(confirmations.cancel(pendingId(confirmations))).toBe(true);
    expect(state.createCalls).toEqual([]);
  });

  it("rejects a missing workspace and non-array args", async () => {
    const { paseo } = makeFake();
    const { tools } = makeRuntime(paseo);
    await expect(call(tools, "paseo_terminal_create", {})).rejects.toThrow(/workspace is empty/);
    await expect(call(tools, "paseo_terminal_create", { workspace: "beta", args: "test" })).rejects.toThrow(/must be an array/);
  });

  it("surfaces create errors", async () => {
    const { paseo } = makeFake({ createError: new Error("permission denied: workspace.write") });
    const { tools } = makeRuntime(paseo);
    await expect(call(tools, "paseo_terminal_create", { workspace: "beta" })).rejects.toThrow(/workspace.write/);
  });
});

describe("paseo_terminal_rename", () => {
  it("renames directly and announces the change", async () => {
    const { paseo, state } = makeFake();
    const { tools, confirmations } = makeRuntime(paseo);
    const output = await call(tools, "paseo_terminal_rename", { terminal: "shell", name: "main" });
    expect(output).toContain("Renamed terminal shell");
    expect(output).toContain("'main'");
    expect(state.renamed).toEqual([{ terminalId: "term-shell-bbbb", name: "main" }]);
    expect(confirmations.list()).toEqual([]);
  });

  it("rejects an empty name", async () => {
    const { paseo } = makeFake();
    const { tools } = makeRuntime(paseo);
    await expect(call(tools, "paseo_terminal_rename", { terminal: "shell", name: "  " })).rejects.toThrow(/name is empty/);
  });
});

describe("paseo_terminal_kill", () => {
  it("requires confirmation with id, name and workspace, then kills", async () => {
    const { paseo, state } = makeFake();
    const { tools, confirmations } = makeRuntime(paseo);
    const output = await call(tools, "paseo_terminal_kill", { terminal: "build" });
    expect(state.killed).toEqual([]);
    expect(output).toContain("term-bu");
    expect(output).toContain("term-build-aaaa");
    expect(output).toContain("alpha");
    expect(output).toContain("ws-alpha-1111");

    await expect(confirmations.confirm(pendingId(confirmations), "no")).rejects.toThrow(/say yes/);
    expect(state.killed).toEqual([]);
    const result = await confirmations.confirm(pendingId(confirmations), "yes");
    expect(result).toContain("Killed terminal build");
    expect(state.killed).toEqual(["term-build-aaaa"]);
  });

  it("does not kill when the pending action is cancelled", async () => {
    const { paseo, state } = makeFake();
    const { tools, confirmations } = makeRuntime(paseo);
    await call(tools, "paseo_terminal_kill", { terminal: "build" });
    expect(confirmations.cancel(pendingId(confirmations))).toBe(true);
    expect(state.killed).toEqual([]);
  });
});

describe("safety surface", () => {
  it("never writes input or sends keys through any terminal tool", async () => {
    const { paseo, state } = makeFake();
    const { tools, confirmations } = makeRuntime(paseo);
    await call(tools, "paseo_terminal_list", {});
    await call(tools, "paseo_terminal_capture", { terminal: "build" });
    await call(tools, "paseo_terminal_create", { workspace: "beta", name: "fresh" });
    await call(tools, "paseo_terminal_rename", { terminal: "shell", name: "main" });
    await call(tools, "paseo_terminal_kill", { terminal: "build" });
    await confirmations.confirm(pendingId(confirmations), "yes");
    expect(state.writes).toEqual([]);
    expect(state.sendKeys).toEqual([]);
  });

  it("exposes exactly the five terminal tools and no write tool", () => {
    const { paseo } = makeFake();
    const { tools } = makeRuntime(paseo);
    expect([...tools.keys()].sort()).toEqual([
      "paseo_terminal_capture",
      "paseo_terminal_create",
      "paseo_terminal_kill",
      "paseo_terminal_list",
      "paseo_terminal_rename",
    ]);
  });
});
