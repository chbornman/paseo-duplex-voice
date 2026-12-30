import { describe, expect, it, vi } from "vitest";
import { ConfirmationManager } from "../confirmations";
import type { PaseoApi } from "../paseo-tools";
import { agentTools } from "./agents";
import type { DuplexTool, ToolRuntime } from "./types";

function makeAgent(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "1111111-aaaa",
    title: "Alpha session",
    status: "idle",
    provider: "claude",
    model: "claude-sonnet",
    cwd: "/tmp/alpha",
    updatedAt: "2026-01-01T00:00:00Z",
    pendingPermissions: [],
    availableModes: [
      { id: "default", label: "Default" },
      { id: "plan", label: "Plan" },
    ],
    archivedAt: undefined,
    background: false,
    ...overrides,
  };
}

function createHandle(agent: Record<string, unknown>) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const handle: any = {
    refresh: vi.fn(async () => ({ agent, project: null })),
    timeline: {
      refetch: vi.fn(async () => ({ entries: [] })),
    },
    queue: {
      list: vi.fn(async () => ({ held: false, items: [] })),
      withdraw: vi.fn(async (messageId: string) => ({
        withdrawn: true,
        item: { id: messageId, seq: 1, enqueuedAt: "2026-01-01T00:00:00Z", text: "queued" },
      })),
      promote: vi.fn(async () => ({ promoted: true })),
    },
    backgroundWork: {
      list: vi.fn(async () => []),
    },
    providerSubagents: {
      list: vi.fn(async () => ({ subagents: [] })),
    },
    cancel: vi.fn(async () => undefined),
    update: vi.fn(async () => undefined),
    applyConfig: vi.fn(async () => ({ notice: null })),
    switchProvider: vi.fn(async () => ({ agent })),
  };
  return handle;
}

function setup(agents: Record<string, unknown>[]) {
  const agent = agents[0]!;
  const handle = createHandle(agent);
  const confirmations = new ConfirmationManager();
  const paseo = {
    agents: {
      list: vi.fn(async () => ({
        entries: agents.map((entry) => ({ agent: entry })),
        requestId: "req-1",
        pageInfo: {},
      })),
      ref: vi.fn(() => handle),
    },
  } as unknown as PaseoApi;
  const runtime = {
    paseo,
    confirmations,
    navigation: {},
    remember: async () => ({ id: "mem-1", text: "", tags: [], createdAt: "" }),
    forget: async () => false,
    createWatch: async () => ({ id: "watch-1" }),
    cancelWatch: async () => false,
    memory: () => [],
    broadcastState: () => undefined,
  } as unknown as ToolRuntime;
  const tools = agentTools(runtime);
  return { tools, handle, confirmations, runtime };
}

function tool(tools: DuplexTool[], name: string): DuplexTool {
  const found = tools.find((entry) => entry.name === name);
  if (!found) throw new Error(`tool ${name} not registered`);
  return found;
}

async function confirmPending(confirmations: ConfirmationManager, output: string): Promise<string> {
  const id = output.match(/Action ID: (\S+)/)?.[1];
  expect(id).toBeTruthy();
  return confirmations.confirm(id!, "yes");
}

describe("agentTools", () => {
  it("registers the todo, queue, control, config, and read-only list tools", () => {
    const { tools } = setup([makeAgent()]);
    expect(tools.map((entry) => entry.name).sort()).toEqual(
      [
        "paseo_apply_session_config",
        "paseo_cancel_session",
        "paseo_list_background_work",
        "paseo_list_queue",
        "paseo_list_subagents",
        "paseo_list_todos",
        "paseo_promote_queued_message",
        "paseo_rename_session",
        "paseo_set_session_labels",
        "paseo_switch_session_provider",
        "paseo_withdraw_queued_message",
      ].sort(),
    );
  });

  it("surfaces ambiguity when the target matches multiple sessions", async () => {
    const { tools } = setup([
      makeAgent({ id: "1111111-aaaa", title: "Alpha" }),
      makeAgent({ id: "2222222-bbbb", title: "Alpha" }),
    ]);
    await expect(tool(tools, "paseo_list_todos").execute({ target: "Alpha" })).rejects.toThrow(
      /multiple Paseo sessions match/,
    );
  });

  it("reads the last todo item and derives status when status is missing", async () => {
    const { tools, handle } = setup([makeAgent()]);
    handle.timeline.refetch.mockResolvedValue({
      entries: [
        { item: { type: "todo", items: [{ text: "Old task", completed: false }] } },
        { item: { type: "assistant_message", text: "working" } },
        {
          item: {
            type: "todo",
            items: [
              { text: "Ship it", completed: true },
              { text: "Write docs", status: "in_progress", activeForm: "Writing docs" },
              { text: "Review PR", status: "pending", id: "t3" },
            ],
          },
        },
      ],
    });

    const output = await tool(tools, "paseo_list_todos").execute({ target: "Alpha" });

    expect(handle.timeline.refetch).toHaveBeenCalledWith({ direction: "tail", limit: 80 });
    expect(output).toContain("[completed] Ship it");
    expect(output).toContain("[in_progress] Write docs");
    expect(output).toContain("activeForm: Writing docs");
    expect(output).toContain("[pending] Review PR");
    expect(output).toContain("id: t3");
    expect(output).toContain("Counts: 1 completed, 1 in progress, 1 pending (3 total).");
    expect(output).not.toContain("Old task");
  });

  it("reports when no todo list exists", async () => {
    const { tools } = setup([makeAgent()]);
    const output = await tool(tools, "paseo_list_todos").execute({ target: "1111111" });
    expect(output).toContain("No todo list found");
  });

  it("lists queued messages with ids and held state", async () => {
    const { tools, handle } = setup([makeAgent()]);
    handle.queue.list.mockResolvedValue({
      held: true,
      items: [
        { id: "q1", seq: 1, enqueuedAt: "2026-01-01T01:00:00Z", text: "run tests", attachments: [] },
      ],
    });
    const output = await tool(tools, "paseo_list_queue").execute({ target: "Alpha" });
    expect(output).toContain("q1");
    expect(output).toContain("run tests");
    expect(output).toContain("Queue is held.");
  });

  it("reports queue feature-gate errors gracefully", async () => {
    const { tools, handle } = setup([makeAgent()]);
    handle.queue.list.mockRejectedValue(new Error("queue feature unavailable"));
    const output = await tool(tools, "paseo_list_queue").execute({ target: "Alpha" });
    expect(output).toContain("Queued messages unavailable: queue feature unavailable");
  });

  it("requires an explicit messageId and confirms before withdrawing", async () => {
    const { tools, handle, confirmations } = setup([makeAgent()]);
    await expect(
      tool(tools, "paseo_withdraw_queued_message").execute({ target: "Alpha" }),
    ).rejects.toThrow(/messageId is required/);

    const output = await tool(tools, "paseo_withdraw_queued_message").execute({
      target: "Alpha",
      messageId: "q1",
    });
    expect(output).toContain("Pending confirmation");
    expect(output).toContain("Action ID: act_");
    expect(handle.queue.withdraw).not.toHaveBeenCalled();

    const result = await confirmPending(confirmations, output);
    expect(handle.queue.withdraw).toHaveBeenCalledWith("q1");
    expect(result).toContain("Withdrew queued message q1");
  });

  it("requires an explicit activeTurnBehavior and confirms before promoting", async () => {
    const { tools, handle, confirmations } = setup([makeAgent()]);
    await expect(
      tool(tools, "paseo_promote_queued_message").execute({ target: "Alpha", messageId: "q1" }),
    ).rejects.toThrow(/activeTurnBehavior is required/);

    const output = await tool(tools, "paseo_promote_queued_message").execute({
      target: "Alpha",
      messageId: "q1",
      activeTurnBehavior: "steer",
    });
    expect(handle.queue.promote).not.toHaveBeenCalled();
    const result = await confirmPending(confirmations, output);
    expect(handle.queue.promote).toHaveBeenCalledWith("q1", "steer");
    expect(result).toContain("Promoted queued message q1");
  });

  it("confirms cancel only while the session is running", async () => {
    const running = setup([makeAgent({ status: "running" })]);
    const pending = await tool(running.tools, "paseo_cancel_session").execute({ target: "Alpha" });
    expect(pending).toContain("Pending confirmation");
    expect(running.handle.cancel).not.toHaveBeenCalled();
    const result = await confirmPending(running.confirmations, pending);
    expect(running.handle.cancel).toHaveBeenCalledTimes(1);
    expect(result).toContain("Cancelled the running turn");

    const idle = setup([makeAgent({ status: "idle" })]);
    const output = await tool(idle.tools, "paseo_cancel_session").execute({ target: "Alpha" });
    expect(output).toContain("is not running");
    expect(idle.handle.cancel).not.toHaveBeenCalled();
    expect(idle.confirmations.list()).toEqual([]);
  });

  it("renames and labels directly without confirmation", async () => {
    const { tools, handle, confirmations } = setup([makeAgent()]);
    const renamed = await tool(tools, "paseo_rename_session").execute({
      target: "Alpha",
      title: "Beta session",
    });
    expect(handle.update).toHaveBeenCalledWith({ title: "Beta session" });
    expect(renamed).toContain("Renamed session 1111111 to 'Beta session'.");

    const labelled = await tool(tools, "paseo_set_session_labels").execute({
      target: "Alpha",
      labels: { team: "voice", env: "dev" },
    });
    expect(handle.update).toHaveBeenLastCalledWith({ labels: { team: "voice", env: "dev" } });
    expect(labelled).toContain("team=voice");
    expect(confirmations.list()).toEqual([]);
  });

  it("rejects empty titles and non-string labels", async () => {
    const { tools } = setup([makeAgent()]);
    await expect(
      tool(tools, "paseo_rename_session").execute({ target: "Alpha", title: "  " }),
    ).rejects.toThrow(/title is empty/);
    await expect(
      tool(tools, "paseo_set_session_labels").execute({
        target: "Alpha",
        labels: { team: 42 },
      }),
    ).rejects.toThrow(/must be a string/);
    await expect(
      tool(tools, "paseo_set_session_labels").execute({ target: "Alpha", labels: {} }),
    ).rejects.toThrow(/must not be empty/);
  });

  it("validates applyConfig fields and mode, then confirms with expectedProvider", async () => {
    const { tools, handle, confirmations } = setup([makeAgent()]);
    await expect(
      tool(tools, "paseo_apply_session_config").execute({ target: "Alpha" }),
    ).rejects.toThrow(/at least one of model, modeId, or thinkingOptionId/);
    await expect(
      tool(tools, "paseo_apply_session_config").execute({ target: "Alpha", modeId: "bogus" }),
    ).rejects.toThrow(/not available/);

    handle.applyConfig.mockResolvedValue({
      notice: { type: "warning", message: "takes effect on the next turn" },
    });
    const pending = await tool(tools, "paseo_apply_session_config").execute({
      target: "Alpha",
      model: "claude-opus",
      modeId: "plan",
    });
    expect(pending).toContain("Pending confirmation");
    expect(handle.applyConfig).not.toHaveBeenCalled();

    const result = await confirmPending(confirmations, pending);
    expect(handle.applyConfig).toHaveBeenCalledWith(
      { model: "claude-opus", modeId: "plan" },
      { expectedProvider: "claude" },
    );
    expect(result).toContain("Applied config");
    expect(result).toContain("Provider notice (warning): takes effect on the next turn");
  });

  it("defaults switchProvider to reject and passes interrupt only when requested", async () => {
    const { tools, handle, confirmations } = setup([makeAgent()]);
    const pending = await tool(tools, "paseo_switch_session_provider").execute({
      target: "Alpha",
      provider: "codex",
      model: "gpt-5",
    });
    expect(handle.switchProvider).not.toHaveBeenCalled();
    await confirmPending(confirmations, pending);
    expect(handle.switchProvider).toHaveBeenCalledWith({
      provider: "codex",
      activeTurnBehavior: "reject",
      model: "gpt-5",
    });

    const interrupt = setup([makeAgent()]);
    const pendingInterrupt = await tool(interrupt.tools, "paseo_switch_session_provider").execute({
      target: "Alpha",
      provider: "codex",
      activeTurnBehavior: "interrupt",
    });
    await confirmPending(interrupt.confirmations, pendingInterrupt);
    expect(interrupt.handle.switchProvider).toHaveBeenCalledWith({
      provider: "codex",
      activeTurnBehavior: "interrupt",
    });
  });

  it("refuses to switch provider while permissions are pending", async () => {
    const { tools, handle, confirmations } = setup([
      makeAgent({ pendingPermissions: [{ id: "perm-1" }] }),
    ]);
    await expect(
      tool(tools, "paseo_switch_session_provider").execute({ target: "Alpha", provider: "codex" }),
    ).rejects.toThrow(/permission\(s\) are pending/);
    expect(handle.switchProvider).not.toHaveBeenCalled();
    expect(confirmations.list()).toEqual([]);
  });

  it("lists background work and reports feature-gate errors gracefully", async () => {
    const { tools, handle } = setup([makeAgent()]);
    handle.backgroundWork.list.mockResolvedValue([
      {
        id: "bg1",
        kind: "shell",
        description: "npm run build",
        startedAt: "2026-01-01T02:00:00Z",
        canStop: true,
      },
    ]);
    const output = await tool(tools, "paseo_list_background_work").execute({ target: "Alpha" });
    expect(output).toContain("bg1");
    expect(output).toContain("npm run build");

    handle.backgroundWork.list.mockRejectedValue(new Error("background work unsupported"));
    const unavailable = await tool(tools, "paseo_list_background_work").execute({
      target: "Alpha",
    });
    expect(unavailable).toContain("Background work unavailable: background work unsupported");
  });

  it("lists subagents with includeArchived passthrough and reports errors gracefully", async () => {
    const { tools, handle } = setup([makeAgent()]);
    handle.providerSubagents.list.mockResolvedValue({
      subagents: [
        {
          id: "sub1",
          parentAgentId: "1111111-aaaa",
          provider: "claude",
          title: "Research helper",
          description: null,
          status: "running",
          createdAt: "2026-01-01T00:00:00Z",
          updatedAt: "2026-01-01T00:00:00Z",
          toolCallId: null,
        },
      ],
    });
    const output = await tool(tools, "paseo_list_subagents").execute({
      target: "Alpha",
      includeArchived: true,
    });
    expect(handle.providerSubagents.list).toHaveBeenCalledWith({ includeArchived: true });
    expect(output).toContain("sub1");
    expect(output).toContain("Research helper");

    handle.providerSubagents.list.mockRejectedValue(new Error("providerSubagents feature unavailable"));
    const unavailable = await tool(tools, "paseo_list_subagents").execute({ target: "Alpha" });
    expect(handle.providerSubagents.list).toHaveBeenLastCalledWith({ includeArchived: false });
    expect(unavailable).toContain(
      "Subagents unavailable: providerSubagents feature unavailable",
    );
  });
});
