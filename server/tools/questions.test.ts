import { describe, expect, it } from "vitest";
import { ConfirmationManager } from "../confirmations";
import { questionTools } from "./questions";
import type { ToolRuntime } from "./types";

type FakeAgent = Record<string, unknown> & {
  id: string;
  pendingPermissions: unknown[];
};

interface RespondCall {
  requestId: string;
  response: Record<string, unknown>;
  wait?: boolean;
  timeoutMs?: number;
}

interface FakeState {
  listAgents: FakeAgent[];
  refreshed: Map<string, FakeAgent>;
  calls: RespondCall[];
  refreshCalls: string[];
  respondError?: Error;
}

function agent(id: string, title: string, pendingPermissions: unknown[] = []): FakeAgent {
  return {
    id,
    title,
    status: "idle",
    cwd: "/tmp",
    updatedAt: "2026-01-01T00:00:00.000Z",
    archivedAt: null,
    background: false,
    provider: "pi",
    pendingPermissions,
  };
}

function makeRuntime(state: FakeState): { runtime: ToolRuntime; confirmations: ConfirmationManager } {
  const confirmations = new ConfirmationManager();
  const paseo = {
    agents: {
      list: async () => ({ entries: state.listAgents.map((entry) => ({ agent: entry })) }),
      ref: (entry: FakeAgent) => ({
        id: entry.id,
        pendingPermissions: entry.pendingPermissions ?? null,
        current: () => state.refreshed.get(entry.id) ?? entry,
        refresh: async () => {
          state.refreshCalls.push(entry.id);
          const refreshed = state.refreshed.get(entry.id) ?? entry;
          return { agent: refreshed, project: null };
        },
        respondToPermission: async (options: RespondCall) => {
          state.calls.push(options);
          if (state.respondError) throw state.respondError;
        },
      }),
    },
  };
  const runtime = {
    paseo,
    confirmations,
    navigation: {},
    remember: async () => ({ id: "mem", text: "", tags: [], createdAt: "" }),
    forget: async () => false,
    createWatch: async () => ({ id: "watch" }),
    cancelWatch: async () => false,
    memory: () => [],
    broadcastState: () => undefined,
  } as unknown as ToolRuntime;
  return { runtime, confirmations };
}

function tool(tools: ReturnType<typeof questionTools>, name: string) {
  const found = tools.find((candidate) => candidate.name === name);
  if (!found) throw new Error(`tool ${name} missing`);
  return found;
}

function pendingId(output: string): string {
  const match = output.match(/Pending confirmation (act_[a-f0-9]+)/);
  if (!match) throw new Error(`no pending confirmation in: ${output}`);
  return match[1];
}

function questionRequest(overrides: Record<string, unknown> = {}) {
  return {
    id: "req-question",
    provider: "pi",
    name: "AskUserQuestion",
    kind: "question",
    title: "Pick options",
    input: {
      questions: [
        {
          question: "Which fruits do you like?",
          header: "Fruits",
          options: [
            { label: "Apple", description: "Sweet" },
            { label: "Banana" },
            { label: "Cherry" },
          ],
          multiSelect: true,
          allowOther: true,
        },
        {
          question: "Which provider?",
          header: "Provider",
          options: [{ label: "Claude Code" }, { label: "Codex" }],
          multiSelect: false,
          allowOther: true,
        },
      ],
    },
    ...overrides,
  };
}

function planRequest(overrides: Record<string, unknown> = {}) {
  return {
    id: "req-plan",
    provider: "pi",
    name: "ExitPlanMode",
    kind: "plan",
    title: "Implement plan?",
    detail: { type: "plan", text: "Do the thing in three steps" },
    suggestions: [{ rule: "allow" }, { rule: "allow" }],
    actions: [
      { id: "implement", label: "Implement plan", behavior: "allow", intent: "implement" },
      { id: "dismiss", label: "Dismiss", behavior: "deny", intent: "dismiss" },
    ],
    ...overrides,
  };
}

function toolRequest(overrides: Record<string, unknown> = {}) {
  return {
    id: "req-tool",
    provider: "pi",
    name: "Bash",
    kind: "tool",
    title: "Run command",
    input: { command: "ls -la" },
    detail: { type: "shell", command: "ls -la", cwd: "/tmp" },
    actions: [
      { id: "allow", label: "Allow", behavior: "allow" },
      { id: "deny", label: "Deny", behavior: "deny" },
    ],
    ...overrides,
  };
}

describe("questionTools list and read", () => {
  it("lists pending cards across active agents and for one target", async () => {
    const state: FakeState = {
      listAgents: [
        agent("agent-1111111", "Alpha", [questionRequest()]),
        agent("agent-2222222", "Beta", [toolRequest()]),
      ],
      refreshed: new Map(),
      calls: [],
      refreshCalls: [],
    };
    const { runtime } = makeRuntime(state);
    const tools = questionTools(runtime);

    const all = await tool(tools, "paseo_list_questions").execute({});
    expect(all).toContain("req-question");
    expect(all).toContain("req-tool");
    expect(all).toContain("agent-1");
    expect(all).toContain("kind=question");
    expect(all).toContain("kind=tool");
    expect(all).toContain("name=AskUserQuestion");
    expect(all).toContain("title=Pick options");
    expect(state.refreshCalls).toContain("agent-1111111");

    const one = await tool(tools, "paseo_list_questions").execute({ target: "Beta" });
    expect(one).toContain("req-tool");
    expect(one).not.toContain("req-question");
  });

  it("renders question cards with numbered options and flags", async () => {
    const state: FakeState = {
      listAgents: [agent("agent-1111111", "Alpha", [questionRequest()])],
      refreshed: new Map(),
      calls: [],
      refreshCalls: [],
    };
    const { runtime } = makeRuntime(state);
    const output = await tool(questionTools(runtime), "paseo_read_question").execute({
      target: "Alpha",
      requestId: "req-question",
    });
    expect(output).toContain("Question 1 [Fruits]: Which fruits do you like?");
    expect(output).toContain("1. Apple - Sweet");
    expect(output).toContain("2. Banana");
    expect(output).toContain("multiSelect=yes");
    expect(output).toContain("allowOther=yes");
    expect(output).toContain("allowEmpty=no");
    expect(output).toContain("Question 2 [Provider]");
  });

  it("renders plan and tool cards with actions, suggestions, MCP and input", async () => {
    const state: FakeState = {
      listAgents: [
        agent("agent-1111111", "Alpha", [
          planRequest(),
          toolRequest({
            id: "req-mcp",
            name: "run",
            mcp: { server: "fs", tool: "run" },
            input: { command: "ls" },
            detail: { type: "shell", command: "ls" },
          }),
        ]),
      ],
      refreshed: new Map(),
      calls: [],
      refreshCalls: [],
    };
    const { runtime } = makeRuntime(state);
    const tools = questionTools(runtime);

    const plan = await tool(tools, "paseo_read_question").execute({
      target: "Alpha",
      requestId: "req-plan",
    });
    expect(plan).toContain("Suggestions: 2");
    expect(plan).toContain("implement: Implement plan (allow, intent=implement)");
    expect(plan).toContain("plan: Do the thing in three steps");

    const mcp = await tool(tools, "paseo_read_question").execute({
      target: "Alpha",
      requestId: "req-mcp",
    });
    expect(mcp).toContain("MCP: fs/run");
    expect(mcp).toContain("shell command: ls");
    expect(mcp).toContain("Input:");
  });

  it("rejects a stale request after refresh", async () => {
    const state: FakeState = {
      listAgents: [agent("agent-1111111", "Alpha", [questionRequest()])],
      refreshed: new Map([["agent-1111111", agent("agent-1111111", "Alpha", [])]]),
      calls: [],
      refreshCalls: [],
    };
    const { runtime } = makeRuntime(state);
    await expect(
      tool(questionTools(runtime), "paseo_read_question").execute({
        target: "Alpha",
        requestId: "req-question",
      }),
    ).rejects.toThrow(/no longer pending/);
    expect(state.calls).toHaveLength(0);
  });
});

describe("paseo_answer_question", () => {
  it("sends a direct single-select answer with wait:true", async () => {
    const single = questionRequest({
      input: {
        questions: [
          {
            question: "Pick one",
            header: "Choice",
            options: [{ label: "A" }, { label: "B" }],
            multiSelect: false,
          },
        ],
      },
    });
    const state: FakeState = {
      listAgents: [agent("agent-1111111", "Alpha", [single])],
      refreshed: new Map(),
      calls: [],
      refreshCalls: [],
    };
    const { runtime } = makeRuntime(state);
    const output = await tool(questionTools(runtime), "paseo_answer_question").execute({
      target: "Alpha",
      requestId: "req-question",
      answers: [{ questionIndex: 0, optionIndexes: [1] }],
    });
    expect(output).toContain("Answered request req-question");
    expect(state.calls).toHaveLength(1);
    expect(state.calls[0].wait).toBe(true);
    expect(state.calls[0].timeoutMs).toBe(15000);
    expect(state.calls[0].response.behavior).toBe("allow");
    const updatedInput = state.calls[0].response.updatedInput as Record<string, unknown>;
    expect(updatedInput.answers).toEqual({ Choice: "B", "Pick one": "B" });
    expect(updatedInput.questions).toBeDefined();
  });

  it("requires confirmation for multi-select and other text, then builds both answer keys", async () => {
    const duplicateHeaders = questionRequest({
      input: {
        questions: [
          {
            question: "Which fruits do you like?",
            header: "Choice",
            options: [{ label: "Apple" }, { label: "Banana" }, { label: "Cherry" }],
            multiSelect: true,
            allowOther: true,
          },
          {
            question: "Which provider?",
            header: "Choice",
            options: [{ label: "Claude Code" }, { label: "Codex" }],
            multiSelect: false,
            allowOther: true,
          },
        ],
      },
    });
    const state: FakeState = {
      listAgents: [agent("agent-1111111", "Alpha", [duplicateHeaders])],
      refreshed: new Map(),
      calls: [],
      refreshCalls: [],
    };
    const { runtime, confirmations } = makeRuntime(state);
    const output = await tool(questionTools(runtime), "paseo_answer_question").execute({
      target: "Alpha",
      requestId: "req-question",
      answers: [
        { questionIndex: 0, optionIndexes: [0, 2], otherText: "durian" },
        { questionIndex: 1, optionIndexes: [1], otherText: "OpenCode" },
      ],
    });
    expect(output).toContain("Pending confirmation");
    expect(state.calls).toHaveLength(0);

    const confirmed = await confirmations.confirm(pendingId(output), "yes");
    expect(confirmed).toContain("Answered request req-question");
    expect(state.calls).toHaveLength(1);
    expect(state.calls[0].wait).toBe(true);
    expect(state.calls[0].timeoutMs).toBe(15000);
    const updatedInput = state.calls[0].response.updatedInput as Record<string, unknown>;
    expect(updatedInput.answers).toEqual({
      Choice: "OpenCode",
      "Which fruits do you like?": "Apple, Cherry, durian",
      "Which provider?": "OpenCode",
    });
  });

  it("rejects incomplete answers and stale requests without sending", async () => {
    const state: FakeState = {
      listAgents: [agent("agent-1111111", "Alpha", [questionRequest()])],
      refreshed: new Map(),
      calls: [],
      refreshCalls: [],
    };
    const { runtime } = makeRuntime(state);
    await expect(
      tool(questionTools(runtime), "paseo_answer_question").execute({
        target: "Alpha",
        requestId: "req-question",
        answers: [{ questionIndex: 0, optionIndexes: [0] }],
      }),
    ).rejects.toThrow(/Incomplete answers/);
    expect(state.calls).toHaveLength(0);

    state.refreshed.set("agent-1111111", agent("agent-1111111", "Alpha", []));
    await expect(
      tool(questionTools(runtime), "paseo_answer_question").execute({
        target: "Alpha",
        requestId: "req-question",
        answers: [
          { questionIndex: 0, optionIndexes: [0] },
          { questionIndex: 1, optionIndexes: [0] },
        ],
      }),
    ).rejects.toThrow(/no longer pending/);
    expect(state.calls).toHaveLength(0);
  });

  it("rejects non-question requests", async () => {
    const state: FakeState = {
      listAgents: [agent("agent-1111111", "Alpha", [planRequest()])],
      refreshed: new Map(),
      calls: [],
      refreshCalls: [],
    };
    const { runtime } = makeRuntime(state);
    await expect(
      tool(questionTools(runtime), "paseo_answer_question").execute({
        target: "Alpha",
        requestId: "req-plan",
        answers: [{ questionIndex: 0, optionIndexes: [0] }],
      }),
    ).rejects.toThrow(/not a question/);
    expect(state.calls).toHaveLength(0);
  });
});

describe("paseo_decide_permission", () => {
  it("requires confirmation for a plan implement action, then sends the selected action", async () => {
    const state: FakeState = {
      listAgents: [agent("agent-1111111", "Alpha", [planRequest()])],
      refreshed: new Map(),
      calls: [],
      refreshCalls: [],
    };
    const { runtime, confirmations } = makeRuntime(state);
    const output = await tool(questionTools(runtime), "paseo_decide_permission").execute({
      target: "Alpha",
      requestId: "req-plan",
      actionId: "implement",
    });
    expect(output).toContain("Pending confirmation");
    expect(state.calls).toHaveLength(0);

    await confirmations.confirm(pendingId(output), "yes");
    expect(state.calls).toHaveLength(1);
    expect(state.calls[0].response).toEqual({
      behavior: "allow",
      selectedActionId: "implement",
    });
    expect(state.calls[0].wait).toBe(true);
    expect(state.calls[0].timeoutMs).toBe(15000);
  });

  it("requires confirmation for destructive tool allows and sends safe allows directly", async () => {
    const state: FakeState = {
      listAgents: [agent("agent-1111111", "Alpha", [toolRequest()])],
      refreshed: new Map(),
      calls: [],
      refreshCalls: [],
    };
    const { runtime, confirmations } = makeRuntime(state);
    const tools = questionTools(runtime);

    const destructive = await tool(tools, "paseo_decide_permission").execute({
      target: "Alpha",
      requestId: "req-tool",
      actionId: "allow",
    });
    expect(destructive).toContain("Pending confirmation");
    expect(state.calls).toHaveLength(0);
    await confirmations.confirm(pendingId(destructive), "yes");
    expect(state.calls[0].response).toEqual({ behavior: "allow", selectedActionId: "allow" });
    expect(state.calls[0].wait).toBe(true);

    const readOnly = toolRequest({
      id: "req-read",
      name: "Read",
      detail: { type: "read", filePath: "/tmp/file" },
      input: { filePath: "/tmp/file" },
    });
    state.listAgents[0] = agent("agent-1111111", "Alpha", [readOnly]);
    const direct = await tool(tools, "paseo_decide_permission").execute({
      target: "Alpha",
      requestId: "req-read",
      actionId: "allow",
    });
    expect(direct).toContain("Decided request req-read");
    expect(state.calls[1].wait).toBe(true);
  });

  it("requires confirmation when the tool input looks destructive even for a generic name", async () => {
    const generic = toolRequest({
      name: "custom_tool",
      input: { command: "git push origin main" },
      detail: { type: "plain_text", text: "push changes" },
    });
    const state: FakeState = {
      listAgents: [agent("agent-1111111", "Alpha", [generic])],
      refreshed: new Map(),
      calls: [],
      refreshCalls: [],
    };
    const { runtime } = makeRuntime(state);
    const output = await tool(questionTools(runtime), "paseo_decide_permission").execute({
      target: "Alpha",
      requestId: "req-tool",
      actionId: "allow",
    });
    expect(output).toContain("Pending confirmation");
    expect(state.calls).toHaveLength(0);
  });

  it("sends a deny directly and reports available actions for a missing action", async () => {
    const state: FakeState = {
      listAgents: [agent("agent-1111111", "Alpha", [planRequest()])],
      refreshed: new Map(),
      calls: [],
      refreshCalls: [],
    };
    const { runtime } = makeRuntime(state);
    const tools = questionTools(runtime);

    const denied = await tool(tools, "paseo_decide_permission").execute({
      target: "Alpha",
      requestId: "req-plan",
      actionId: "dismiss",
    });
    expect(denied).toContain('chose "Dismiss"');
    expect(state.calls[0].response).toEqual({ behavior: "deny", selectedActionId: "dismiss" });

    await expect(
      tool(tools, "paseo_decide_permission").execute({
        target: "Alpha",
        requestId: "req-plan",
        actionId: "nope",
      }),
    ).rejects.toThrow(/Available actions: implement.*dismiss/);
    expect(state.calls).toHaveLength(1);
  });
});

describe("paseo_dismiss_question", () => {
  it("submits empty answers when every question is allowEmpty with no options", async () => {
    const empty = questionRequest({
      input: {
        questions: [
          {
            question: "Optional comment?",
            header: "Response",
            options: [],
            multiSelect: false,
            allowEmpty: true,
          },
        ],
      },
    });
    const state: FakeState = {
      listAgents: [agent("agent-1111111", "Alpha", [empty])],
      refreshed: new Map(),
      calls: [],
      refreshCalls: [],
    };
    const { runtime } = makeRuntime(state);
    const output = await tool(questionTools(runtime), "paseo_dismiss_question").execute({
      target: "Alpha",
      requestId: "req-question",
    });
    expect(output).toContain("submitted empty answers");
    expect(state.calls).toHaveLength(1);
    expect(state.calls[0].wait).toBe(true);
    expect(state.calls[0].response.behavior).toBe("allow");
    const updatedInput = state.calls[0].response.updatedInput as Record<string, unknown>;
    expect(updatedInput.answers).toEqual({ Response: "", "Optional comment?": "" });
  });

  it("denies with 'Dismissed by user' otherwise", async () => {
    const state: FakeState = {
      listAgents: [agent("agent-1111111", "Alpha", [questionRequest()])],
      refreshed: new Map(),
      calls: [],
      refreshCalls: [],
    };
    const { runtime } = makeRuntime(state);
    const output = await tool(questionTools(runtime), "paseo_dismiss_question").execute({
      target: "Alpha",
      requestId: "req-question",
    });
    expect(output).toContain("denying it");
    expect(state.calls[0].response).toEqual({ behavior: "deny", message: "Dismissed by user" });
    expect(state.calls[0].wait).toBe(true);
    expect(state.calls[0].timeoutMs).toBe(15000);
  });
});
