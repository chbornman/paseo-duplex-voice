import { describe, expect, it } from "vitest";
import { ConfirmationManager } from "../confirmations";
import type { PaseoApi } from "../paseo-tools";
import { automationTools } from "./automation";
import type { DuplexTool, ToolRuntime } from "./types";

interface FakeScript {
  scriptName: string;
  type: "script" | "service";
  hostname: string;
  port: number | null;
  lifecycle: "running" | "stopped";
  health: "healthy" | "unhealthy" | null;
  exitCode: number | null;
  terminalId: string | null;
}

interface FakeWorkspace {
  id: string;
  name: string;
  title: string | null;
  workspaceDirectory: string;
  projectRootPath: string | null;
  status: string;
  pinnedAt: string | null;
  labels: string[];
  scripts: FakeScript[];
  archiveWarnings?: Array<{ message: string; code?: string }>;
}

interface FakeArchived {
  workspaceId: string;
  projectId: string | null;
  projectName: string | null;
  name: string;
  branch: string | null;
  archivedAt: string;
  agents: Array<{ id: string; title: string | null; provider: string }>;
}

interface FakeProject {
  projectId: string;
  projectDisplayName: string;
  projectCustomName: string | null;
  projectRootPath: string;
  projectKind: "git" | "non_git" | "directory";
  removeBlocked?: Array<{ workspaceId: string; warnings: Array<{ message: string }> }>;
}

interface FakeRun {
  id: string;
  scheduledFor: string;
  startedAt: string;
  endedAt: string | null;
  status: "running" | "succeeded" | "failed";
  agentId: string | null;
  workspaceId: string | null;
  output: string | null;
  error: string | null;
}

interface FakeSchedule {
  id: string;
  name: string | null;
  prompt: string;
  cadence: Record<string, unknown>;
  target: Record<string, unknown>;
  status: "active" | "paused" | "completed";
  createdAt: string;
  updatedAt: string;
  nextRunAt: string | null;
  lastRunAt: string | null;
  pausedAt: string | null;
  expiresAt: string | null;
  maxRuns: number | null;
  runs: FakeRun[];
  failNextRun?: boolean;
}

interface FakeState {
  workspaces: FakeWorkspace[];
  archived: FakeArchived[];
  archivedStates: Map<string, FakeWorkspace>;
  projects: FakeProject[];
  schedules: FakeSchedule[];
  denySchedules: boolean;
  runOnceCalls: Array<{ id: string; options: Record<string, unknown> | undefined }>;
  nextId: number;
}

function script(name: string, lifecycle: FakeScript["lifecycle"] = "stopped"): FakeScript {
  return {
    scriptName: name,
    type: "service",
    hostname: "localhost",
    port: 3000,
    lifecycle,
    health: lifecycle === "running" ? "healthy" : null,
    exitCode: null,
    terminalId: null,
  };
}

function workspace(id: string, name: string, dir: string, scripts: FakeScript[] = []): FakeWorkspace {
  return {
    id,
    name,
    title: null,
    workspaceDirectory: dir,
    projectRootPath: dir,
    status: "idle",
    pinnedAt: null,
    labels: [],
    scripts,
  };
}

function schedule(id: string, name: string | null, overrides: Partial<FakeSchedule> = {}): FakeSchedule {
  return {
    id,
    name,
    prompt: "Check the inbox",
    cadence: { type: "cron", expression: "0 9 * * *", timezone: "UTC" },
    target: { type: "new-agent", config: { provider: "pi/fovea/auto", cwd: "/home/caleb" } },
    status: "active",
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    nextRunAt: "2026-01-02T09:00:00Z",
    lastRunAt: null,
    pausedAt: null,
    expiresAt: null,
    maxRuns: null,
    runs: [],
    ...overrides,
  };
}

function emptyState(): FakeState {
  return {
    workspaces: [],
    archived: [],
    archivedStates: new Map(),
    projects: [],
    schedules: [],
    denySchedules: false,
    runOnceCalls: [],
    nextId: 1,
  };
}

function buildFakeApi(state: FakeState): any {
  const findWorkspace = (id: string) =>
    state.workspaces.find((item) => item.id === id) ??
    state.archivedStates.get(id) ??
    null;

  const handleFor = (input: string | FakeWorkspace) => {
    const id = typeof input === "string" ? input : input.id;
    const current = () => findWorkspace(id);
    return {
      id,
      current,
      refresh: async () => current(),
      setTitle: async (title: string | null) => {
        const ws = findWorkspace(id);
        if (ws) ws.title = title;
        return { title };
      },
      setPinned: async (pinned: boolean) => {
        const ws = findWorkspace(id);
        if (ws) ws.pinnedAt = pinned ? "2026-01-03T00:00:00Z" : null;
        return { pinnedAt: ws?.pinnedAt ?? null };
      },
      setLabel: async (name: string, options: { assigned: boolean; color?: string }) => {
        const ws = findWorkspace(id);
        if (ws) {
          ws.labels = options.assigned
            ? [...new Set([...ws.labels, name])]
            : ws.labels.filter((label) => label !== name);
        }
        return { labels: [...(ws?.labels ?? [])] };
      },
      archive: async (options: { force?: boolean } = {}) => {
        const ws = findWorkspace(id);
        if (!ws) throw new Error(`workspace ${id} not found`);
        if (ws.archiveWarnings && ws.archiveWarnings.length > 0 && !options.force) {
          return {
            requestId: "req-archive",
            workspaceId: id,
            archivedAt: null,
            error: null,
            warnings: ws.archiveWarnings,
          };
        }
        state.workspaces = state.workspaces.filter((item) => item.id !== id);
        state.archivedStates.set(id, ws);
        state.archived = [
          {
            workspaceId: id,
            projectId: null,
            projectName: null,
            name: ws.name,
            branch: null,
            archivedAt: "2026-01-03T00:00:00Z",
            agents: [],
          },
          ...state.archived,
        ];
        return {
          requestId: "req-archive",
          workspaceId: id,
          archivedAt: "2026-01-03T00:00:00Z",
          error: null,
        };
      },
      restore: async () => {
        const ws = state.archivedStates.get(id);
        if (!ws) throw new Error(`archived workspace ${id} not found`);
        state.archivedStates.delete(id);
        state.archived = state.archived.filter((item) => item.workspaceId !== id);
        state.workspaces.push(ws);
      },
      scripts: {
        list: async () => [...(findWorkspace(id)?.scripts ?? [])],
        start: async (name: string) => {
          const entry = findWorkspace(id)?.scripts.find((item) => item.scriptName === name);
          if (!entry) throw new Error(`script ${name} not found`);
          entry.lifecycle = "running";
          entry.health = "healthy";
          return { ...entry };
        },
        stop: async (name: string) => {
          const entry = findWorkspace(id)?.scripts.find((item) => item.scriptName === name);
          if (!entry) throw new Error(`script ${name} not found`);
          entry.lifecycle = "stopped";
          entry.health = null;
          return { ...entry };
        },
      },
    };
  };

  const summaryOf = (entry: FakeSchedule) => {
    const { runs: _runs, failNextRun: _fail, ...summary } = entry;
    return summary;
  };

  const requireSchedules = () => {
    if (state.denySchedules) {
      throw new Error("Permission denied: schedules require automation.manage");
    }
  };

  return {
    workspaces: {
      list: async () => ({ entries: state.workspaces, requestId: "req-list" }),
      listArchived: async () => ({ workspaces: state.archived, hasMore: false }),
      ref: handleFor,
      archive: async (input: string | FakeWorkspace, options: { force?: boolean } = {}) =>
        handleFor(input).archive(options),
    },
    projects: {
      list: async () => ({ projects: state.projects, requestId: "req-projects" }),
      add: async (cwd: string) => {
        const project: FakeProject = {
          projectId: `proj-${state.nextId++}`,
          projectDisplayName: cwd.split("/").filter(Boolean).pop() ?? cwd,
          projectCustomName: null,
          projectRootPath: cwd,
          projectKind: "directory",
        };
        state.projects.push(project);
        return project;
      },
      rename: async (projectId: string, customName: string | null) => {
        const project = state.projects.find((item) => item.projectId === projectId);
        if (!project) throw new Error(`project ${projectId} not found`);
        project.projectCustomName = customName;
        return { customName };
      },
      remove: async (projectId: string, options: { force?: boolean; timeoutMs?: number } = {}) => {
        const project = state.projects.find((item) => item.projectId === projectId);
        if (!project) throw new Error(`project ${projectId} not found`);
        if (project.removeBlocked && !options.force) {
          return { status: "blocked", blocked: project.removeBlocked, removedWorkspaceIds: [] };
        }
        state.projects = state.projects.filter((item) => item.projectId !== projectId);
        return { status: "removed", removedWorkspaceIds: ["ws-11111111"] };
      },
    },
    schedules: {
      list: async () => {
        requireSchedules();
        return state.schedules.map(summaryOf);
      },
      inspect: async (id: string) => {
        requireSchedules();
        return state.schedules.find((item) => item.id === id) ?? null;
      },
      logs: async (id: string) => {
        requireSchedules();
        return [...(state.schedules.find((item) => item.id === id)?.runs ?? [])];
      },
      create: async (options: any) => {
        requireSchedules();
        const entry = schedule(`sched-${state.nextId++}`, options.name ?? null, {
          prompt: options.prompt,
          cadence: options.cadence,
          target: options.target,
          maxRuns: options.maxRuns ?? null,
        });
        state.schedules.push(entry);
        return summaryOf(entry);
      },
      pause: async (id: string) => {
        requireSchedules();
        const entry = state.schedules.find((item) => item.id === id);
        if (!entry) throw new Error(`schedule ${id} not found`);
        entry.status = "paused";
        return summaryOf(entry);
      },
      resume: async (id: string) => {
        requireSchedules();
        const entry = state.schedules.find((item) => item.id === id);
        if (!entry) throw new Error(`schedule ${id} not found`);
        entry.status = "active";
        return summaryOf(entry);
      },
      delete: async (id: string) => {
        requireSchedules();
        state.schedules = state.schedules.filter((item) => item.id !== id);
      },
      runOnce: async (id: string, options?: Record<string, unknown>) => {
        requireSchedules();
        state.runOnceCalls.push({ id, options });
        const entry = state.schedules.find((item) => item.id === id);
        if (!entry) throw new Error(`schedule ${id} not found`);
        const failed = entry.failNextRun === true;
        entry.runs.push({
          id: `run-${state.nextId++}`,
          scheduledFor: "2026-01-02T09:00:00Z",
          startedAt: "2026-01-02T09:00:01Z",
          endedAt: "2026-01-02T09:00:05Z",
          status: failed ? "failed" : "succeeded",
          agentId: "agent-1234567",
          workspaceId: null,
          output: failed ? null : "done",
          error: failed ? "agent exited with code 1" : null,
        });
        entry.lastRunAt = "2026-01-02T09:00:01Z";
        return entry;
      },
    },
  };
}

function makeRuntime(state: FakeState) {
  const confirmations = new ConfirmationManager();
  const runtime = {
    paseo: buildFakeApi(state) as unknown as PaseoApi,
    confirmations,
    navigation: {},
    remember: async () => ({ id: "m1", text: "", tags: [], createdAt: "" }),
    forget: async () => false,
    createWatch: async () => ({ id: "w1", target: "", targetId: "", targetName: "", condition: "turn_completed", note: "", createdAt: "" }),
    cancelWatch: async () => false,
    memory: () => [],
    broadcastState: () => undefined,
  } as unknown as ToolRuntime;
  return { runtime, confirmations, tools: automationTools(runtime) };
}

function tool(tools: DuplexTool[], name: string): DuplexTool {
  const found = tools.find((item) => item.name === name);
  if (!found) throw new Error(`tool ${name} not registered`);
  return found;
}

async function confirmOnly(confirmations: ConfirmationManager): Promise<string> {
  const pending = confirmations.list();
  expect(pending).toHaveLength(1);
  return confirmations.confirm(pending[0].id, "yes");
}

function seedWorkspaces(): FakeState {
  const state = emptyState();
  state.workspaces = [
    workspace("ws-11111111", "api", "/home/caleb/projects/api", [script("dev"), script("worker", "running")]),
    workspace("ws-22222222", "web-front", "/home/caleb/projects/web-front"),
    workspace("ws-33333333", "web-back", "/home/caleb/projects/web-back"),
  ];
  return state;
}

describe("automationTools registration", () => {
  it("registers unique automation tools without workspace list duplicates", () => {
    const { tools } = makeRuntime(emptyState());
    const names = tools.map((item) => item.name);
    expect(new Set(names).size).toBe(names.length);
    expect(names).toContain("paseo_list_projects");
    expect(names).toContain("paseo_list_scripts");
    expect(names).toContain("paseo_list_schedules");
    expect(names).toContain("paseo_schedule_logs");
    expect(names).toContain("paseo_archive_workspace");
    expect(names).toContain("paseo_create_schedule");
    expect(names).not.toContain("paseo_list_workspaces");
  });
});

describe("workspace resolution and metadata", () => {
  it("resolves workspaces by short ID, name and cwd and reports ambiguity", async () => {
    const { tools } = makeRuntime(seedWorkspaces());
    const setTitle = tool(tools, "paseo_set_workspace_title");
    await expect(setTitle.execute({ workspace: "ws-111", title: "API by short id" })).resolves.toContain(
      "API by short id",
    );
    await expect(setTitle.execute({ workspace: "api", title: "API by name" })).resolves.toContain("API by name");
    await expect(
      setTitle.execute({ workspace: "/home/caleb/projects/web-front", title: "Web front" }),
    ).resolves.toContain("Web front");
    await expect(setTitle.execute({ workspace: "web", title: "Ambiguous" })).rejects.toThrow(
      /multiple workspaces match 'web'/,
    );
    await expect(setTitle.execute({ workspace: "nope", title: "Missing" })).rejects.toThrow(
      /no workspace matches 'nope'/,
    );
  });

  it("executes title, pin and label changes directly without confirmation", async () => {
    const state = seedWorkspaces();
    const { tools, confirmations } = makeRuntime(state);
    await tool(tools, "paseo_pin_workspace").execute({ workspace: "api", pinned: true });
    expect(state.workspaces[0].pinnedAt).toBeTruthy();
    await tool(tools, "paseo_pin_workspace").execute({ workspace: "api", pinned: false });
    expect(state.workspaces[0].pinnedAt).toBeNull();
    const labelled = await tool(tools, "paseo_set_workspace_label").execute({
      workspace: "api",
      label: "backend",
      assigned: true,
      color: "emerald",
    });
    expect(labelled).toContain("backend");
    expect(state.workspaces[0].labels).toEqual(["backend"]);
    await expect(
      tool(tools, "paseo_set_workspace_label").execute({
        workspace: "api",
        label: "backend",
        assigned: true,
        color: "chartreuse",
      }),
    ).rejects.toThrow(/unknown label color/);
    expect(confirmations.list()).toEqual([]);
  });
});

describe("workspace archive and restore", () => {
  it("blocks archive on warnings and requires a new confirmed force call", async () => {
    const state = seedWorkspaces();
    state.workspaces[0].archiveWarnings = [{ message: "Agents still running", code: "agents_running" }];
    const { tools, confirmations } = makeRuntime(state);
    const archive = tool(tools, "paseo_archive_workspace");

    const pendingText = await archive.execute({ workspace: "api" });
    expect(pendingText).toContain("Pending action");
    expect(pendingText).toContain("Archive workspace api");
    expect(state.workspaces).toHaveLength(3);

    const pending = confirmations.list();
    expect(pending).toHaveLength(1);
    await expect(confirmations.confirm(pending[0].id, "no")).rejects.toThrow(/say yes/);
    const blocked = await confirmations.confirm(pending[0].id, "yes");
    expect(blocked).toContain("blocked by warnings");
    expect(blocked).toContain("Agents still running");
    expect(blocked).toContain("force true");
    expect(state.workspaces).toHaveLength(3);

    const forced = await archive.execute({ workspace: "api", force: true });
    expect(forced).toContain("with force");
    await expect(confirmOnly(confirmations)).resolves.toContain("Archived workspace api");
    expect(state.workspaces.map((item) => item.id)).not.toContain("ws-11111111");
    expect(state.archived.map((item) => item.workspaceId)).toContain("ws-11111111");
  });

  it("restores an archived workspace only after confirmation", async () => {
    const state = seedWorkspaces();
    const archived = workspace("ws-99999999", "old-api", "/home/caleb/projects/old-api");
    state.archivedStates.set(archived.id, archived);
    state.archived.push({
      workspaceId: archived.id,
      projectId: null,
      projectName: null,
      name: "old-api",
      branch: null,
      archivedAt: "2026-01-01T00:00:00Z",
      agents: [],
    });
    const { tools, confirmations } = makeRuntime(state);
    const pendingText = await tool(tools, "paseo_restore_workspace").execute({ workspace: "old-api" });
    expect(pendingText).toContain("Restore archived workspace old-api");
    expect(state.workspaces).toHaveLength(3);
    await expect(confirmOnly(confirmations)).resolves.toContain("Restored workspace old-api");
    expect(state.workspaces.map((item) => item.id)).toContain("ws-99999999");
  });
});

describe("projects", () => {
  it("adds projects behind confirmation and renames directly", async () => {
    const state = emptyState();
    const { tools, confirmations } = makeRuntime(state);
    const pendingText = await tool(tools, "paseo_add_project").execute({ path: "~/projects/new-app" });
    expect(pendingText).toContain("Add project at");
    expect(state.projects).toHaveLength(0);
    await expect(confirmOnly(confirmations)).resolves.toContain("Added project");
    expect(state.projects).toHaveLength(1);
    expect(state.projects[0].projectRootPath).toContain("new-app");

    await expect(
      tool(tools, "paseo_rename_project").execute({ project: state.projects[0].projectId, title: "New App" }),
    ).resolves.toContain("New App");
    expect(state.projects[0].projectCustomName).toBe("New App");
    expect(confirmations.list()).toEqual([]);
  });

  it("reports blocked workspaces when project removal is blocked", async () => {
    const state = emptyState();
    state.projects.push({
      projectId: "proj-1111111",
      projectDisplayName: "blocked-app",
      projectCustomName: null,
      projectRootPath: "/home/caleb/projects/blocked-app",
      projectKind: "git",
      removeBlocked: [
        { workspaceId: "ws-11111111", warnings: [{ message: "Workspace has running agents" }] },
      ],
    });
    state.projects.push({
      projectId: "proj-2222222",
      projectDisplayName: "clean-app",
      projectCustomName: null,
      projectRootPath: "/home/caleb/projects/clean-app",
      projectKind: "git",
    });
    const { tools, confirmations } = makeRuntime(state);
    const remove = tool(tools, "paseo_remove_project");
    await remove.execute({ project: "blocked-app" });
    const blocked = await confirmOnly(confirmations);
    expect(blocked).toContain("was not removed");
    expect(blocked).toContain("ws-1111");
    expect(blocked).toContain("Workspace has running agents");
    expect(state.projects).toHaveLength(2);

    await remove.execute({ project: "clean-app" });
    await expect(confirmOnly(confirmations)).resolves.toContain("Removed project clean-app");
    expect(state.projects.map((item) => item.projectId)).toEqual(["proj-1111111"]);
  });
});

describe("scripts", () => {
  it("lists, starts and stops scripts with confirmation for stop", async () => {
    const state = seedWorkspaces();
    const { tools, confirmations } = makeRuntime(state);
    const list = await tool(tools, "paseo_list_scripts").execute({ workspace: "api" });
    expect(list).toContain("dev");
    expect(list).toContain("worker");
    expect(list).toContain("lifecycle=running");

    await expect(tool(tools, "paseo_start_script").execute({ workspace: "api", name: "dev" })).resolves.toContain(
      "Started script dev",
    );
    expect(state.workspaces[0].scripts[0].lifecycle).toBe("running");
    await expect(tool(tools, "paseo_start_script").execute({ workspace: "api", name: "dev" })).resolves.toContain(
      "already running",
    );
    await expect(tool(tools, "paseo_start_script").execute({ workspace: "api", name: "missing" })).rejects.toThrow(
      /no script 'missing'.*available: dev, worker/,
    );

    const pendingText = await tool(tools, "paseo_stop_script").execute({ workspace: "api", name: "worker" });
    expect(pendingText).toContain("Stop script worker");
    expect(state.workspaces[0].scripts[1].lifecycle).toBe("running");
    await expect(confirmOnly(confirmations)).resolves.toContain("Stopped script worker");
    expect(state.workspaces[0].scripts[1].lifecycle).toBe("stopped");
  });
});

describe("schedules", () => {
  it("lists schedules and resolves by exact name before prefix matches", async () => {
    const state = emptyState();
    state.schedules = [schedule("sched-1111111", "nightly"), schedule("sched-2222222", "nightly-report")];
    const { tools } = makeRuntime(state);
    const list = await tool(tools, "paseo_list_schedules").execute({});
    expect(list).toContain("nightly");
    expect(list).toContain("cron '0 9 * * *' timezone=UTC");
    await expect(tool(tools, "paseo_pause_schedule").execute({ name: "nightly" })).resolves.toContain(
      "Paused schedule nightly",
    );
    expect(state.schedules[0].status).toBe("paused");
    expect(state.schedules[1].status).toBe("active");
    await expect(tool(tools, "paseo_pause_schedule").execute({ name: "night" })).rejects.toThrow(
      /multiple schedules match 'night'/,
    );
    await expect(tool(tools, "paseo_resume_schedule").execute({ name: "nightly" })).resolves.toContain(
      "Resumed schedule nightly",
    );
  });

  it("validates cron and timezone before creating a pending action", async () => {
    const { tools, confirmations } = makeRuntime(emptyState());
    const create = tool(tools, "paseo_create_schedule");
    const base = { prompt: "Do it", cron: "0 9 * * *", provider: "pi/fovea/auto", cwd: "/home/caleb" };
    await expect(create.execute({ ...base, cron: "0 9 * *" })).rejects.toThrow(/5 fields/);
    await expect(create.execute({ ...base, cron: "99 * * * *" })).rejects.toThrow(/invalid cron minute/);
    await expect(create.execute({ ...base, cron: "0 9 * * FUNDAY" })).rejects.toThrow(/invalid cron day of week/);
    await expect(create.execute({ ...base, timezone: "Mars/Olympus" })).rejects.toThrow(/unknown timezone/);
    await expect(create.execute({ prompt: "Do it", cron: "0 9 * * *", cwd: "/home/caleb" })).rejects.toThrow(
      /provider is required/,
    );
    await expect(create.execute({ prompt: "Do it", cron: "0 9 * * *", provider: "pi/fovea/auto" })).rejects.toThrow(
      /cwd is required/,
    );
    await expect(create.execute({ ...base, maxRuns: 0 })).rejects.toThrow(/maxRuns must be a positive integer/);
    expect(confirmations.list()).toEqual([]);
  });

  it("creates a schedule behind confirmation and reads it back", async () => {
    const state = emptyState();
    const { tools, confirmations } = makeRuntime(state);
    const pendingText = await tool(tools, "paseo_create_schedule").execute({
      name: "morning",
      prompt: "Summarize overnight changes",
      cron: "30 8 * * 1-5",
      timezone: "America/New_York",
      provider: "pi/fovea/auto",
      cwd: "/home/caleb/projects/api",
      maxRuns: 10,
    });
    expect(pendingText).toContain("Create schedule 'morning'");
    expect(pendingText).toContain("America/New_York");
    expect(state.schedules).toHaveLength(0);
    const created = await confirmOnly(confirmations);
    expect(created).toContain("Created schedule morning");
    expect(created).toContain("cron '30 8 * * 1-5' timezone=America/New_York");
    expect(created).toContain("pi/fovea/auto");
    expect(created).toContain("/home/caleb/projects/api");
    expect(state.schedules).toHaveLength(1);
    expect(state.schedules[0].maxRuns).toBe(10);
  });

  it("deletes schedules behind confirmation", async () => {
    const state = emptyState();
    state.schedules = [schedule("sched-1111111", "temporary")];
    const { tools, confirmations } = makeRuntime(state);
    await tool(tools, "paseo_delete_schedule").execute({ name: "temporary" });
    expect(state.schedules).toHaveLength(1);
    await expect(confirmOnly(confirmations)).resolves.toContain("Deleted schedule temporary");
    expect(state.schedules).toHaveLength(0);
  });

  it("runs a schedule once with a timeout and reports failed runs", async () => {
    const state = emptyState();
    state.schedules = [
      schedule("sched-1111111", "good", { runs: [] }),
      schedule("sched-2222222", "bad", { failNextRun: true }),
    ];
    const { tools, confirmations } = makeRuntime(state);
    const runOnce = tool(tools, "paseo_run_schedule_once");
    await runOnce.execute({ name: "good" });
    await expect(confirmOnly(confirmations)).resolves.toContain("status=succeeded");
    expect(state.runOnceCalls[0].options).toMatchObject({ timeoutMs: 30_000 });

    await runOnce.execute({ name: "bad" });
    const failed = await confirmOnly(confirmations);
    expect(failed).toContain("status=failed");
    expect(failed).toContain("agent exited with code 1");
  });

  it("shows schedule logs and surfaces permission denials cleanly", async () => {
    const state = emptyState();
    state.schedules = [
      schedule("sched-1111111", "logged", {
        runs: [
          {
            id: "run-1111111",
            scheduledFor: "2026-01-02T09:00:00Z",
            startedAt: "2026-01-02T09:00:01Z",
            endedAt: "2026-01-02T09:00:05Z",
            status: "succeeded",
            agentId: "agent-1234567",
            workspaceId: null,
            output: "all good",
            error: null,
          },
        ],
      }),
    ];
    const { tools } = makeRuntime(state);
    const logs = await tool(tools, "paseo_schedule_logs").execute({ name: "logged" });
    expect(logs).toContain("status=succeeded");
    expect(logs).toContain("output: all good");

    state.denySchedules = true;
    await expect(tool(tools, "paseo_list_schedules").execute({})).rejects.toThrow(
      /Schedule access denied.*automation\.manage/,
    );
  });
});

describe("output clipping", () => {
  it("clips long project lists to the tool output limit", async () => {
    const state = emptyState();
    for (let index = 0; index < 25; index += 1) {
      state.projects.push({
        projectId: `proj-${String(index).padStart(7, "0")}`,
        projectDisplayName: `project-${index}-${"x".repeat(90)}`,
        projectCustomName: null,
        projectRootPath: `/home/caleb/projects/project-${index}`,
        projectKind: "git",
      });
    }
    const { tools } = makeRuntime(state);
    const output = await tool(tools, "paseo_list_projects").execute({});
    expect(output.length).toBeLessThanOrEqual(3000);
    expect(output.endsWith("...")).toBe(true);
  });
});
