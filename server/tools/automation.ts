import { homedir } from "node:os";
import path from "node:path";
import { MAX_TOOL_OUTPUT_CHARS } from "../../shared/voice";
import type { PaseoApi } from "../paseo-tools";
import { stringArg, type DuplexTool, type ToolRuntime } from "./types";

type WorkspaceEntry = Awaited<ReturnType<PaseoApi["workspaces"]["list"]>>["entries"][number];
type ArchivedWorkspace = Awaited<
  ReturnType<PaseoApi["workspaces"]["listArchived"]>
>["workspaces"][number];
type WorkspaceHandle = ReturnType<PaseoApi["workspaces"]["ref"]>;
type ProjectEntry = Awaited<ReturnType<PaseoApi["projects"]["list"]>>["projects"][number];
type ScheduleSummary = Awaited<ReturnType<PaseoApi["schedules"]["list"]>>[number];
type ScheduleDetail = Awaited<ReturnType<PaseoApi["schedules"]["inspect"]>>;
type ScheduleRun = Awaited<ReturnType<PaseoApi["schedules"]["logs"]>>[number];
type ScriptEntry = Awaited<ReturnType<WorkspaceHandle["scripts"]["list"]>>[number];
type LabelColor = NonNullable<Parameters<WorkspaceHandle["setLabel"]>[1]["color"]>;
type ScheduleCreateOptions = Parameters<PaseoApi["schedules"]["create"]>[0];

const LABEL_COLORS = [
  "violet",
  "sky",
  "emerald",
  "orange",
  "pink",
  "indigo",
  "teal",
  "red",
  "amber",
  "blue",
] as const;

const RUN_ONCE_TIMEOUT_MS = 30_000;
const RESTORE_TIMEOUT_MS = 30_000;
const REMOVE_TIMEOUT_MS = 30_000;
const MAX_PROMPT_CHARS = 4000;
const MAX_LIST_ITEMS = 20;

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

function cleanQuery(value: string): string {
  return String(value ?? "").trim().replace(/^["']|["']$/g, "");
}

function normalizePath(value: string): string {
  let result = cleanQuery(value);
  if (result.startsWith("~")) result = path.join(homedir(), result.slice(1));
  return result.replace(/\/+$/, "") || "/";
}

function booleanArg(args: Record<string, unknown>, name: string): boolean | undefined {
  const value = args[name];
  if (value === undefined) return undefined;
  if (typeof value === "boolean") return value;
  throw new Error(`${name} must be true or false`);
}

function requiredBoolean(args: Record<string, unknown>, name: string): boolean {
  const value = booleanArg(args, name);
  if (value === undefined) throw new Error(`${name} is required`);
  return value;
}

function workspaceDisplayName(workspace: WorkspaceEntry): string {
  return String(workspace.title ?? workspace.name ?? "(untitled)").split(/\s+/).join(" ");
}

function workspacePaths(workspace: WorkspaceEntry): string[] {
  return [workspace.workspaceDirectory, workspace.projectRootPath]
    .filter((value): value is string => typeof value === "string" && value.length > 0)
    .map(normalizePath);
}

function matchById<T>(items: readonly T[], query: string, getId: (item: T) => string): T[] {
  const needle = query.toLowerCase();
  return items.filter((item) => {
    const id = getId(item).toLowerCase();
    return id === needle || shortId(id) === needle || (needle.length >= 4 && id.startsWith(needle));
  });
}

function ambiguousError(kind: string, query: string, choices: string[]): Error {
  return new Error(
    `multiple ${kind} match '${query}': ${choices.slice(0, 5).join("; ")}. Ask which one or use the short ID`,
  );
}

function uniqueMatch<T>(matches: T[], kind: string, query: string, describe: (item: T) => string): T {
  if (matches.length === 1) return matches[0];
  if (matches.length > 1) throw ambiguousError(`${kind}s`, query, matches.map(describe));
  throw new Error(`no ${kind} matches '${query}'`);
}

async function activeWorkspaces(paseo: PaseoApi): Promise<WorkspaceEntry[]> {
  const result = await paseo.workspaces.list();
  return result.entries;
}

async function resolveWorkspace(
  paseo: PaseoApi,
  queryInput: string,
): Promise<{ workspace: WorkspaceEntry; handle: WorkspaceHandle }> {
  const query = cleanQuery(queryInput);
  if (!query) throw new Error("workspace is empty");
  const workspaces = await activeWorkspaces(paseo);

  const byId = matchById(workspaces, query, (item) => item.id);
  if (byId.length > 0) {
    const workspace = uniqueMatch(byId, "workspace", query, (item) =>
      `${shortId(item.id)} (${workspaceDisplayName(item)})`,
    );
    return { workspace, handle: paseo.workspaces.ref(workspace) };
  }

  const needle = query.toLowerCase();
  const compactNeedle = compact(query);
  const byName = workspaces.filter(
    (item) =>
      workspaceDisplayName(item).toLowerCase() === needle ||
      (compactNeedle.length > 0 && compact(workspaceDisplayName(item)) === compactNeedle),
  );
  if (byName.length > 0) {
    const workspace = uniqueMatch(byName, "workspace", query, (item) =>
      `${shortId(item.id)} (${workspaceDisplayName(item)})`,
    );
    return { workspace, handle: paseo.workspaces.ref(workspace) };
  }

  const normalizedQuery = normalizePath(query);
  const byPath = workspaces.filter((item) => workspacePaths(item).includes(normalizedQuery));
  if (byPath.length > 0) {
    const workspace = uniqueMatch(byPath, "workspace", query, (item) =>
      `${shortId(item.id)} (${workspaceDisplayName(item)})`,
    );
    return { workspace, handle: paseo.workspaces.ref(workspace) };
  }

  const byNameContains = workspaces.filter((item) =>
    workspaceDisplayName(item).toLowerCase().includes(needle),
  );
  const workspace = uniqueMatch(byNameContains, "workspace", query, (item) =>
    `${shortId(item.id)} (${workspaceDisplayName(item)})`,
  );
  return { workspace, handle: paseo.workspaces.ref(workspace) };
}

async function resolveArchivedWorkspace(
  paseo: PaseoApi,
  queryInput: string,
): Promise<ArchivedWorkspace> {
  const query = cleanQuery(queryInput);
  if (!query) throw new Error("workspace is empty");
  const { workspaces } = await paseo.workspaces.listArchived();

  const byId = matchById(workspaces, query, (item) => item.workspaceId);
  if (byId.length > 0) {
    return uniqueMatch(byId, "archived workspace", query, (item) =>
      `${shortId(item.workspaceId)} (${item.name})`,
    );
  }

  const needle = query.toLowerCase();
  const compactNeedle = compact(query);
  const byName = workspaces.filter(
    (item) => item.name.toLowerCase() === needle || compact(item.name) === compactNeedle,
  );
  if (byName.length > 0) {
    return uniqueMatch(byName, "archived workspace", query, (item) =>
      `${shortId(item.workspaceId)} (${item.name})`,
    );
  }

  const byNameContains = workspaces.filter((item) => item.name.toLowerCase().includes(needle));
  return uniqueMatch(byNameContains, "archived workspace", query, (item) =>
    `${shortId(item.workspaceId)} (${item.name})`,
  );
}

function projectDisplayName(project: ProjectEntry): string {
  return String(project.projectCustomName ?? project.projectDisplayName ?? "(unnamed)").split(/\s+/).join(
    " ",
  );
}

async function resolveProject(paseo: PaseoApi, queryInput: string): Promise<ProjectEntry> {
  const query = cleanQuery(queryInput);
  if (!query) throw new Error("project is empty");
  const { projects } = await paseo.projects.list();

  const byId = matchById(projects, query, (item) => item.projectId);
  if (byId.length > 0) {
    return uniqueMatch(byId, "project", query, (item) =>
      `${shortId(item.projectId)} (${projectDisplayName(item)})`,
    );
  }

  const needle = query.toLowerCase();
  const compactNeedle = compact(query);
  const byName = projects.filter(
    (item) =>
      projectDisplayName(item).toLowerCase() === needle ||
      item.projectDisplayName.toLowerCase() === needle ||
      (compactNeedle.length > 0 && compact(projectDisplayName(item)) === compactNeedle),
  );
  if (byName.length > 0) {
    return uniqueMatch(byName, "project", query, (item) =>
      `${shortId(item.projectId)} (${projectDisplayName(item)})`,
    );
  }

  const normalizedQuery = normalizePath(query);
  const byPath = projects.filter((item) => normalizePath(item.projectRootPath) === normalizedQuery);
  if (byPath.length > 0) {
    return uniqueMatch(byPath, "project", query, (item) =>
      `${shortId(item.projectId)} (${projectDisplayName(item)})`,
    );
  }

  const byNameContains = projects.filter((item) =>
    projectDisplayName(item).toLowerCase().includes(needle),
  );
  return uniqueMatch(byNameContains, "project", query, (item) =>
    `${shortId(item.projectId)} (${projectDisplayName(item)})`,
  );
}

function scheduleDisplayName(schedule: ScheduleSummary): string {
  return schedule.name?.trim() ? schedule.name : `(unnamed ${shortId(schedule.id)})`;
}

async function resolveSchedule(paseo: PaseoApi, queryInput: string): Promise<ScheduleSummary> {
  const query = cleanQuery(queryInput);
  if (!query) throw new Error("schedule name is empty");
  const schedules = await callSchedules(() => paseo.schedules.list());

  const byId = matchById(schedules, query, (item) => item.id);
  if (byId.length > 0) {
    return uniqueMatch(byId, "schedule", query, (item) =>
      `${shortId(item.id)} (${scheduleDisplayName(item)})`,
    );
  }

  const needle = query.toLowerCase();
  const byName = schedules.filter(
    (item) => typeof item.name === "string" && item.name.toLowerCase() === needle,
  );
  if (byName.length > 0) {
    return uniqueMatch(byName, "schedule", query, (item) =>
      `${shortId(item.id)} (${scheduleDisplayName(item)})`,
    );
  }

  const byNameContains = schedules.filter(
    (item) => typeof item.name === "string" && item.name.toLowerCase().includes(needle),
  );
  return uniqueMatch(byNameContains, "schedule", query, (item) =>
    `${shortId(item.id)} (${scheduleDisplayName(item)})`,
  );
}

async function resolveScript(
  handle: WorkspaceHandle,
  workspace: WorkspaceEntry,
  nameInput: string,
): Promise<ScriptEntry> {
  const name = cleanQuery(nameInput);
  if (!name) throw new Error("script name is empty");
  const scripts = await handle.scripts.list();
  const exact = scripts.filter((item) => item.scriptName === name);
  const match = exact.length > 0 ? exact : scripts.filter((item) => item.scriptName.toLowerCase() === name.toLowerCase());
  if (match.length === 1) return match[0];
  if (match.length > 1) {
    throw new Error(
      `multiple scripts named '${name}' in workspace ${shortId(workspace.id)} (${workspaceDisplayName(workspace)})`,
    );
  }
  const available = scripts.length > 0 ? scripts.map((item) => item.scriptName).join(", ") : "none";
  throw new Error(
    `no script '${name}' in workspace ${shortId(workspace.id)} (${workspaceDisplayName(workspace)}); available: ${available}`,
  );
}

function pendingConfirmation(runtime: ToolRuntime, summary: string, run: () => Promise<string>): string {
  const pending = runtime.confirmations.request({ summary, run });
  return clip(
    `Pending action ${pending.id}: ${summary}\n` +
      `Read this summary back to the user exactly. Call voice_confirm_action with actionId ${pending.id} ` +
      `and confirmation "yes" only after the user agrees. Do not run it on your own.`,
  );
}

function normalizeScheduleError(error: unknown): unknown {
  const message = error instanceof Error ? error.message : String(error);
  if (/permission|automation\.manage|forbidden|denied/i.test(message)) {
    return new Error(
      `Schedule access denied: ${message} (schedules need the automation.manage permission)`,
    );
  }
  return error instanceof Error ? error : new Error(message);
}

async function callSchedules<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    throw normalizeScheduleError(error);
  }
}

const CRON_FIELD_SPECS = [
  { label: "minute", min: 0, max: 59 },
  { label: "hour", min: 0, max: 23 },
  { label: "day of month", min: 1, max: 31 },
  {
    label: "month",
    min: 1,
    max: 12,
    names: ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"],
  },
  {
    label: "day of week",
    min: 0,
    max: 7,
    names: ["SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT"],
  },
] as const;

function parseCronValue(
  token: string,
  spec: (typeof CRON_FIELD_SPECS)[number],
): number | null {
  if (/^\d+$/.test(token)) {
    const value = Number(token);
    return value >= spec.min && value <= spec.max ? value : null;
  }
  if ("names" in spec && spec.names) {
    const index = (spec.names as readonly string[]).indexOf(token.toUpperCase());
    return index >= 0 ? index + 1 : null;
  }
  return null;
}

function validateCronField(field: string, spec: (typeof CRON_FIELD_SPECS)[number]): void {
  for (const part of field.split(",")) {
    const [base, step] = part.split("/");
    if (!base) throw new Error(`invalid cron ${spec.label} field '${field}'`);
    if (step !== undefined && (!/^\d+$/.test(step) || Number(step) < 1)) {
      throw new Error(`invalid cron ${spec.label} step in '${field}'`);
    }
    if (base === "*") continue;
    const bounds = base.split("-");
    if (bounds.length > 2) throw new Error(`invalid cron ${spec.label} field '${field}'`);
    const first = parseCronValue(bounds[0], spec);
    const second = bounds.length === 2 ? parseCronValue(bounds[1], spec) : first;
    if (first === null || second === null || first > second) {
      throw new Error(`invalid cron ${spec.label} field '${field}'`);
    }
  }
}

export function validateCronExpression(expression: string): void {
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5) {
    throw new Error(
      `cron expression must have 5 fields (minute hour day-of-month month day-of-week), got ${fields.length}: '${expression}'`,
    );
  }
  fields.forEach((field, index) => validateCronField(field, CRON_FIELD_SPECS[index]));
}

function validateTimezone(timezone: string): void {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: timezone });
  } catch {
    throw new Error(`unknown timezone '${timezone}'`);
  }
}

function describeTarget(target: ScheduleSummary["target"]): string {
  if (target.type === "agent") return `agent ${shortId(target.agentId)}`;
  return `new-agent provider=${target.config.provider} cwd=${target.config.cwd}`;
}

type ScheduleLike = ScheduleSummary | NonNullable<ScheduleDetail>;

function describeCadence(schedule: ScheduleLike): string {
  if (schedule.cadence.type !== "cron") return `${schedule.cadence.type} cadence`;
  return `cron '${schedule.cadence.expression}' timezone=${schedule.cadence.timezone ?? "UTC"}`;
}

function formatScheduleLine(schedule: ScheduleSummary): string {
  return (
    `- ${shortId(schedule.id)} | ${scheduleDisplayName(schedule)} | status=${schedule.status} | ` +
    `${describeCadence(schedule)} | target=${describeTarget(schedule.target)}` +
    ` | next=${schedule.nextRunAt ?? "none"} | maxRuns=${schedule.maxRuns ?? "unlimited"}`
  );
}

function formatScheduleDetail(schedule: ScheduleSummary | ScheduleDetail): string {
  if (!schedule) return "Schedule was created, but the host did not return it on read-back.";
  const lines = [
    `Schedule: ${scheduleDisplayName(schedule)} (${shortId(schedule.id)})`,
    `Status: ${schedule.status}`,
    describeCadence(schedule),
    `Target: ${describeTarget(schedule.target)}`,
    `Prompt: ${String(schedule.prompt).split(/\s+/).join(" ").slice(0, 300)}`,
    `Next run: ${schedule.nextRunAt ?? "none"}`,
    `Last run: ${schedule.lastRunAt ?? "never"}`,
    `Max runs: ${schedule.maxRuns ?? "unlimited"}`,
  ];
  return clip(lines.join("\n"));
}

function formatScriptLine(script: ScriptEntry): string {
  const port = script.port === null || script.port === undefined ? "" : ` | port=${script.port}`;
  const health = script.health ? ` | health=${script.health}` : "";
  const exit = script.exitCode === null || script.exitCode === undefined ? "" : ` | exitCode=${script.exitCode}`;
  return `- ${script.scriptName} | lifecycle=${script.lifecycle} | type=${script.type ?? "service"}${port}${health}${exit}`;
}

function formatWarnings(warnings: Array<{ message: string; code?: string; plugin?: { name: string } }>): string {
  return warnings
    .map((warning) => {
      const source = warning.plugin ? ` (${warning.plugin.name})` : "";
      const code = warning.code ? ` [${warning.code}]` : "";
      return `- ${warning.message}${code}${source}`;
    })
    .join("\n");
}

export function automationTools(runtime: ToolRuntime): DuplexTool[] {
  const paseo = runtime.paseo;

  return [
    {
      name: "paseo_list_projects",
      description:
        "List Paseo projects with short ID, display name, root path and kind. Read-only.",
      parameters: { type: "object", properties: {} },
      execute: async () => {
        const { projects } = await paseo.projects.list();
        if (projects.length === 0) return "No projects.";
        const lines = [`${projects.length} project(s):`];
        for (const project of projects.slice(0, MAX_LIST_ITEMS)) {
          lines.push(
            `- ${shortId(project.projectId)} | ${projectDisplayName(project)} | kind=${project.projectKind} | path=${project.projectRootPath}`,
          );
        }
        if (projects.length > MAX_LIST_ITEMS) lines.push(`... and ${projects.length - MAX_LIST_ITEMS} more.`);
        return clip(lines.join("\n"));
      },
    },
    {
      name: "paseo_list_scripts",
      description:
        "List the scripts and services defined in one workspace's paseo.json, with live lifecycle and health. Read-only. Resolve the workspace by ID, prefix, name or path.",
      parameters: {
        type: "object",
        properties: {
          workspace: {
            type: "string",
            description: "Workspace ID, short ID, name or working directory.",
          },
        },
        required: ["workspace"],
      },
      execute: async (args) => {
        const { workspace, handle } = await resolveWorkspace(paseo, stringArg(args, "workspace"));
        const scripts = await handle.scripts.list();
        if (scripts.length === 0) {
          return `No scripts defined in workspace ${workspaceDisplayName(workspace)} (${shortId(workspace.id)}).`;
        }
        return clip(
          [
            `${scripts.length} script(s) in ${workspaceDisplayName(workspace)} (${shortId(workspace.id)}):`,
            ...scripts.slice(0, MAX_LIST_ITEMS).map(formatScriptLine),
          ].join("\n"),
        );
      },
    },
    {
      name: "paseo_list_schedules",
      description:
        "List Paseo cron schedules with short ID, name, status, cron expression, timezone, target and next run. Read-only. Needs automation.manage.",
      parameters: { type: "object", properties: {} },
      execute: async () => {
        const schedules = await callSchedules(() => paseo.schedules.list());
        if (schedules.length === 0) return "No schedules.";
        const lines = [`${schedules.length} schedule(s):`];
        for (const schedule of schedules.slice(0, MAX_LIST_ITEMS)) lines.push(formatScheduleLine(schedule));
        if (schedules.length > MAX_LIST_ITEMS) lines.push(`... and ${schedules.length - MAX_LIST_ITEMS} more.`);
        return clip(lines.join("\n"));
      },
    },
    {
      name: "paseo_schedule_logs",
      description:
        "Show recent runs of one schedule, including status, timestamps, agent, output and error. Read-only. Resolve by schedule ID, name or unique prefix.",
      parameters: {
        type: "object",
        properties: {
          name: { type: "string", description: "Schedule ID, name or unique prefix." },
        },
        required: ["name"],
      },
      execute: async (args) => {
        const schedule = await resolveSchedule(paseo, stringArg(args, "name"));
        const runs = await callSchedules(() => paseo.schedules.logs(schedule.id));
        if (runs.length === 0) {
          return `No runs yet for schedule ${scheduleDisplayName(schedule)} (${shortId(schedule.id)}).`;
        }
        const lines = [`${runs.length} run(s) for ${scheduleDisplayName(schedule)} (${shortId(schedule.id)}):`];
        for (const run of runs.slice(-MAX_LIST_ITEMS)) {
          lines.push(
            `- ${run.id.slice(0, 7)} | status=${run.status} | scheduled=${run.scheduledFor} | started=${run.startedAt} | ended=${run.endedAt ?? "running"}` +
              ` | agent=${run.agentId ? shortId(run.agentId) : "none"}`,
          );
          if (run.error) lines.push(`  error: ${run.error.slice(0, 300)}`);
          if (run.output) lines.push(`  output: ${String(run.output).split(/\s+/).join(" ").slice(0, 300)}`);
        }
        return clip(lines.join("\n"));
      },
    },
    {
      name: "paseo_set_workspace_title",
      description:
        "Set the display title of a workspace. Low-risk metadata change; executes directly and announces the result. Resolve the workspace by ID, prefix, name or path.",
      parameters: {
        type: "object",
        properties: {
          workspace: { type: "string", description: "Workspace ID, short ID, name or working directory." },
          title: { type: "string", description: "New workspace title." },
        },
        required: ["workspace", "title"],
      },
      execute: async (args) => {
        const title = stringArg(args, "title").trim();
        if (!title) throw new Error("title is empty");
        const { workspace, handle } = await resolveWorkspace(paseo, stringArg(args, "workspace"));
        const result = await handle.setTitle(title.slice(0, 120));
        return clip(
          `Set workspace ${workspaceDisplayName(workspace)} (${shortId(workspace.id)}) title to '${result.title ?? title}'.`,
        );
      },
    },
    {
      name: "paseo_pin_workspace",
      description:
        "Pin or unpin a workspace. Low-risk metadata change; executes directly and announces the result. Resolve the workspace by ID, prefix, name or path.",
      parameters: {
        type: "object",
        properties: {
          workspace: { type: "string", description: "Workspace ID, short ID, name or working directory." },
          pinned: { type: "boolean", description: "True to pin, false to unpin." },
        },
        required: ["workspace", "pinned"],
      },
      execute: async (args) => {
        const pinned = requiredBoolean(args, "pinned");
        const { workspace, handle } = await resolveWorkspace(paseo, stringArg(args, "workspace"));
        const result = await handle.setPinned(pinned);
        return clip(
          `${pinned ? "Pinned" : "Unpinned"} workspace ${workspaceDisplayName(workspace)} (${shortId(workspace.id)}).` +
            (result.pinnedAt ? ` Pinned at ${result.pinnedAt}.` : ""),
        );
      },
    },
    {
      name: "paseo_set_workspace_label",
      description:
        "Assign or remove a label on a workspace. Low-risk metadata change; executes directly and announces the result. The color only applies when the label is new. Resolve the workspace by ID, prefix, name or path.",
      parameters: {
        type: "object",
        properties: {
          workspace: { type: "string", description: "Workspace ID, short ID, name or working directory." },
          label: { type: "string", description: "Label name." },
          assigned: { type: "boolean", description: "True to assign the label, false to remove it." },
          color: {
            type: "string",
            enum: [...LABEL_COLORS],
            description: "Label color, only used when the label is new.",
          },
        },
        required: ["workspace", "label", "assigned"],
      },
      execute: async (args) => {
        const label = stringArg(args, "label").trim();
        if (!label) throw new Error("label is empty");
        const assigned = requiredBoolean(args, "assigned");
        const colorInput = stringArg(args, "color").trim();
        if (colorInput && !(LABEL_COLORS as readonly string[]).includes(colorInput)) {
          throw new Error(`unknown label color '${colorInput}'; valid colors: ${LABEL_COLORS.join(", ")}`);
        }
        const { workspace, handle } = await resolveWorkspace(paseo, stringArg(args, "workspace"));
        const result = await handle.setLabel(label, {
          assigned,
          ...(colorInput ? { color: colorInput as LabelColor } : {}),
        });
        return clip(
          `${assigned ? "Assigned" : "Removed"} label '${label}' on workspace ${workspaceDisplayName(workspace)} (${shortId(workspace.id)}). Labels: ${result.labels.join(", ") || "none"}.`,
        );
      },
    },
    {
      name: "paseo_archive_workspace",
      description:
        "Archive a workspace. Requires spoken confirmation. Warnings block the archive and nothing changes; to archive anyway, call again with force true and confirm again. Never auto-forces. Resolve the workspace by ID, prefix, name or path.",
      parameters: {
        type: "object",
        properties: {
          workspace: { type: "string", description: "Workspace ID, short ID, name or working directory." },
          force: {
            type: "boolean",
            description: "Archive even when Paseo or a plugin warns. Only after the user agrees to the warnings.",
          },
        },
        required: ["workspace"],
      },
      execute: async (args) => {
        const force = booleanArg(args, "force") ?? false;
        const { workspace } = await resolveWorkspace(paseo, stringArg(args, "workspace"));
        const summary =
          `Archive workspace ${workspaceDisplayName(workspace)} (${shortId(workspace.id)}, cwd=${workspace.workspaceDirectory || workspace.projectRootPath || "?"})` +
          (force ? " with force, overriding warnings" : "");
        return pendingConfirmation(runtime, summary, async () => {
          const resolved = await resolveWorkspace(paseo, workspace.id);
          const result = await resolved.handle.archive({ force });
          if (result.warnings && result.warnings.length > 0 && !result.archivedAt) {
            return clip(
              `Archive of workspace ${workspaceDisplayName(resolved.workspace)} (${shortId(resolved.workspace.id)}) was blocked by warnings; nothing was archived:\n` +
                `${formatWarnings(result.warnings)}\n` +
                `To archive anyway, call paseo_archive_workspace again with force true and confirm again.`,
            );
          }
          if (result.error) throw new Error(`archive failed: ${result.error}`);
          if (!result.archivedAt) throw new Error("archive did not return an archived timestamp");
          return clip(
            `Archived workspace ${workspaceDisplayName(resolved.workspace)} (${shortId(resolved.workspace.id)}) at ${result.archivedAt}.`,
          );
        });
      },
    },
    {
      name: "paseo_restore_workspace",
      description:
        "Restore an archived workspace. Requires spoken confirmation. Resolve the archived workspace by ID, prefix or name.",
      parameters: {
        type: "object",
        properties: {
          workspace: { type: "string", description: "Archived workspace ID, short ID or name." },
        },
        required: ["workspace"],
      },
      execute: async (args) => {
        const archived = await resolveArchivedWorkspace(paseo, stringArg(args, "workspace"));
        const summary = `Restore archived workspace ${archived.name} (${shortId(archived.workspaceId)})`;
        return pendingConfirmation(runtime, summary, async () => {
          const resolved = await resolveArchivedWorkspace(paseo, archived.workspaceId);
          await paseo.workspaces.ref(resolved.workspaceId).restore({ timeoutMs: RESTORE_TIMEOUT_MS });
          const active = (await activeWorkspaces(paseo)).find((item) => item.id === resolved.workspaceId);
          return clip(
            `Restored workspace ${resolved.name} (${shortId(resolved.workspaceId)})` +
              (active ? `; status=${active.status}` : "."),
          );
        });
      },
    },
    {
      name: "paseo_add_project",
      description:
        "Register a directory as a Paseo project. Requires spoken confirmation. The path is used as given (a leading ~ expands to the home directory).",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Directory path to register as a project." },
        },
        required: ["path"],
      },
      execute: async (args) => {
        const rawPath = stringArg(args, "path").trim();
        if (!rawPath) throw new Error("path is empty");
        const projectPath = rawPath.startsWith("~") ? path.join(homedir(), rawPath.slice(1)) : rawPath;
        return pendingConfirmation(runtime, `Add project at ${projectPath}`, async () => {
          const project = await paseo.projects.add(projectPath);
          return clip(
            `Added project ${projectDisplayName(project)} (${shortId(project.projectId)}) at ${project.projectRootPath}.`,
          );
        });
      },
    },
    {
      name: "paseo_rename_project",
      description:
        "Rename a project. Low-risk metadata change; executes directly and announces the result. Resolve the project by ID, name or path.",
      parameters: {
        type: "object",
        properties: {
          project: { type: "string", description: "Project ID, name or root path." },
          title: { type: "string", description: "New project display name." },
        },
        required: ["project", "title"],
      },
      execute: async (args) => {
        const title = stringArg(args, "title").trim();
        if (!title) throw new Error("title is empty");
        const project = await resolveProject(paseo, stringArg(args, "project"));
        const result = await paseo.projects.rename(project.projectId, title.slice(0, 120));
        return clip(
          `Renamed project ${projectDisplayName(project)} (${shortId(project.projectId)}) to '${result.customName ?? title}'.`,
        );
      },
    },
    {
      name: "paseo_remove_project",
      description:
        "Remove a project and archive its workspaces. Requires spoken confirmation. If warnings block the removal, the blocked workspaces are reported. Resolve the project by ID, name or path.",
      parameters: {
        type: "object",
        properties: {
          project: { type: "string", description: "Project ID, name or root path." },
        },
        required: ["project"],
      },
      execute: async (args) => {
        const project = await resolveProject(paseo, stringArg(args, "project"));
        const summary = `Remove project ${projectDisplayName(project)} (${shortId(project.projectId)}, path=${project.projectRootPath}) and archive its workspaces`;
        return pendingConfirmation(runtime, summary, async () => {
          const resolved = await resolveProject(paseo, project.projectId);
          const result = await paseo.projects.remove(resolved.projectId, {
            timeoutMs: REMOVE_TIMEOUT_MS,
          });
          if (result.status === "blocked") {
            const blocked = result.blocked
              .map((entry) => {
                const warnings = entry.warnings.length > 0 ? formatWarnings(entry.warnings) : "warnings";
                return `- ${shortId(entry.workspaceId)}: ${warnings}`;
              })
              .join("\n");
            return clip(
              `Project ${projectDisplayName(resolved)} (${shortId(resolved.projectId)}) was not removed; blocked workspaces:\n${blocked}` +
                (result.removedWorkspaceIds.length > 0
                  ? `\nAlready archived before the block: ${result.removedWorkspaceIds.map(shortId).join(", ")}`
                  : ""),
            );
          }
          return clip(
            `Removed project ${projectDisplayName(resolved)} (${shortId(resolved.projectId)}).` +
              (result.removedWorkspaceIds.length > 0
                ? ` Archived workspaces: ${result.removedWorkspaceIds.map(shortId).join(", ")}.`
                : ""),
          );
        });
      },
    },
    {
      name: "paseo_start_script",
      description:
        "Start a script or service in a workspace. Executes directly when the workspace and script resolve uniquely; reports if it is already running. Resolve the workspace by ID, prefix, name or path.",
      parameters: {
        type: "object",
        properties: {
          workspace: { type: "string", description: "Workspace ID, short ID, name or working directory." },
          name: { type: "string", description: "Script name from paseo_list_scripts." },
        },
        required: ["workspace", "name"],
      },
      execute: async (args) => {
        const { workspace, handle } = await resolveWorkspace(paseo, stringArg(args, "workspace"));
        const script = await resolveScript(handle, workspace, stringArg(args, "name"));
        if (script.lifecycle === "running") {
          return clip(
            `Script ${script.scriptName} is already running in workspace ${workspaceDisplayName(workspace)} (${shortId(workspace.id)}).`,
          );
        }
        const started = await handle.scripts.start(script.scriptName);
        return clip(
          `Started script ${started.scriptName} in workspace ${workspaceDisplayName(workspace)} (${shortId(workspace.id)}); lifecycle=${started.lifecycle}` +
            (started.port ? ` port=${started.port}` : "") +
            (started.health ? ` health=${started.health}` : "") +
            ".",
        );
      },
    },
    {
      name: "paseo_stop_script",
      description:
        "Stop a running script or service in a workspace. Requires spoken confirmation. Resolve the workspace by ID, prefix, name or path.",
      parameters: {
        type: "object",
        properties: {
          workspace: { type: "string", description: "Workspace ID, short ID, name or working directory." },
          name: { type: "string", description: "Script name from paseo_list_scripts." },
        },
        required: ["workspace", "name"],
      },
      execute: async (args) => {
        const { workspace, handle } = await resolveWorkspace(paseo, stringArg(args, "workspace"));
        const script = await resolveScript(handle, workspace, stringArg(args, "name"));
        if (script.lifecycle !== "running") {
          return clip(
            `Script ${script.scriptName} is already stopped in workspace ${workspaceDisplayName(workspace)} (${shortId(workspace.id)}).`,
          );
        }
        const summary = `Stop script ${script.scriptName} in workspace ${workspaceDisplayName(workspace)} (${shortId(workspace.id)})`;
        return pendingConfirmation(runtime, summary, async () => {
          const resolved = await resolveWorkspace(paseo, workspace.id);
          const current = await resolveScript(resolved.handle, resolved.workspace, script.scriptName);
          if (current.lifecycle !== "running") {
            return clip(
              `Script ${current.scriptName} is already stopped in workspace ${workspaceDisplayName(resolved.workspace)} (${shortId(resolved.workspace.id)}).`,
            );
          }
          const stopped = await resolved.handle.scripts.stop(current.scriptName);
          return clip(
            `Stopped script ${stopped.scriptName} in workspace ${workspaceDisplayName(resolved.workspace)} (${shortId(resolved.workspace.id)}); lifecycle=${stopped.lifecycle}.`,
          );
        });
      },
    },
    {
      name: "paseo_create_schedule",
      description:
        "Create a cron schedule that starts a new agent on each run. Requires spoken confirmation and reads the schedule back. Provider and cwd are required (provider in provider/model form, for example pi/fovea/auto). Cron must have 5 fields; timezone must be an IANA name. Needs automation.manage.",
      parameters: {
        type: "object",
        properties: {
          name: { type: "string", description: "Optional schedule name." },
          prompt: { type: "string", description: "Prompt for each run." },
          cron: {
            type: "string",
            description: "5-field cron expression: minute hour day-of-month month day-of-week.",
          },
          timezone: { type: "string", description: "IANA timezone such as America/New_York. Defaults to UTC." },
          provider: {
            type: "string",
            description: "Provider and model in provider/model form, for example pi/fovea/auto. Required.",
          },
          cwd: { type: "string", description: "Working directory for each run. Required." },
          isolation: {
            type: "string",
            enum: ["local", "worktree"],
            description: "Run isolation. Omit to use the host default.",
          },
          archiveOnFinish: {
            type: "boolean",
            description: "Archive the run's workspace when it finishes.",
          },
          maxRuns: { type: "integer", description: "Maximum number of runs. Omit for unlimited." },
        },
        required: ["prompt", "cron", "provider", "cwd"],
      },
      execute: async (args) => {
        const prompt = stringArg(args, "prompt").trim();
        if (!prompt) throw new Error("prompt is empty");
        if (prompt.length > MAX_PROMPT_CHARS) {
          throw new Error(`prompt is too long (maximum ${MAX_PROMPT_CHARS} characters)`);
        }
        const cron = stringArg(args, "cron").trim();
        if (!cron) throw new Error("cron is empty");
        validateCronExpression(cron);
        const timezone = stringArg(args, "timezone").trim();
        if (timezone) validateTimezone(timezone);
        const provider = stringArg(args, "provider").trim();
        if (!provider || !provider.includes("/") || provider.split("/").some((part) => !part.trim())) {
          throw new Error("provider is required in provider/model form, for example pi/fovea/auto");
        }
        const cwd = stringArg(args, "cwd").trim();
        if (!cwd) throw new Error("cwd is required");
        const isolationRaw = stringArg(args, "isolation").trim();
        if (isolationRaw && isolationRaw !== "local" && isolationRaw !== "worktree") {
          throw new Error("isolation must be 'local' or 'worktree'");
        }
        const archiveOnFinish = booleanArg(args, "archiveOnFinish");
        const maxRunsRaw = args.maxRuns;
        if (
          maxRunsRaw !== undefined &&
          (typeof maxRunsRaw !== "number" || !Number.isInteger(maxRunsRaw) || maxRunsRaw < 1)
        ) {
          throw new Error("maxRuns must be a positive integer");
        }
        const name = stringArg(args, "name").trim();
        if (name.length > 120) throw new Error("name is too long (maximum 120 characters)");

        const options: ScheduleCreateOptions = {
          prompt,
          ...(name ? { name } : {}),
          cadence: {
            type: "cron",
            expression: cron,
            ...(timezone ? { timezone } : {}),
          },
          target: {
            type: "new-agent",
            config: {
              provider,
              cwd,
              ...(archiveOnFinish !== undefined ? { archiveOnFinish } : {}),
              ...(isolationRaw ? { isolation: isolationRaw as "local" | "worktree" } : {}),
            },
          },
          ...(typeof maxRunsRaw === "number" ? { maxRuns: maxRunsRaw } : {}),
        };
        const summary =
          `Create schedule${name ? ` '${name}'` : ""} with cron '${cron}' timezone=${timezone || "UTC"} ` +
          `for provider ${provider} in ${cwd}` +
          (typeof maxRunsRaw === "number" ? `, maxRuns=${maxRunsRaw}` : "") +
          `. Prompt: ${prompt.split(/\s+/).join(" ").slice(0, 160)}`;
        return pendingConfirmation(runtime, summary, async () => {
          const created = await callSchedules(() => paseo.schedules.create(options));
          let readBack: ScheduleSummary | ScheduleDetail | null = created;
          try {
            readBack = await callSchedules(() => paseo.schedules.inspect(created.id));
          } catch {
            readBack = created;
          }
          return clip(
            `Created schedule ${scheduleDisplayName(created)} (${shortId(created.id)}).\n` +
              formatScheduleDetail(readBack ?? created),
          );
        });
      },
    },
    {
      name: "paseo_pause_schedule",
      description:
        "Pause a schedule. Executes directly and announces the new status. Resolve by schedule ID, name or unique prefix.",
      parameters: {
        type: "object",
        properties: {
          name: { type: "string", description: "Schedule ID, name or unique prefix." },
        },
        required: ["name"],
      },
      execute: async (args) => {
        const schedule = await resolveSchedule(paseo, stringArg(args, "name"));
        const paused = await callSchedules(() => paseo.schedules.pause(schedule.id));
        return clip(
          `Paused schedule ${scheduleDisplayName(paused)} (${shortId(paused.id)}); status=${paused.status}.`,
        );
      },
    },
    {
      name: "paseo_resume_schedule",
      description:
        "Resume a paused schedule. Executes directly and announces the new status. Resolve by schedule ID, name or unique prefix.",
      parameters: {
        type: "object",
        properties: {
          name: { type: "string", description: "Schedule ID, name or unique prefix." },
        },
        required: ["name"],
      },
      execute: async (args) => {
        const schedule = await resolveSchedule(paseo, stringArg(args, "name"));
        const resumed = await callSchedules(() => paseo.schedules.resume(schedule.id));
        return clip(
          `Resumed schedule ${scheduleDisplayName(resumed)} (${shortId(resumed.id)}); status=${resumed.status}.`,
        );
      },
    },
    {
      name: "paseo_delete_schedule",
      description:
        "Delete a schedule. Requires spoken confirmation; this cannot be undone. Resolve by schedule ID, name or unique prefix.",
      parameters: {
        type: "object",
        properties: {
          name: { type: "string", description: "Schedule ID, name or unique prefix." },
        },
        required: ["name"],
      },
      execute: async (args) => {
        const schedule = await resolveSchedule(paseo, stringArg(args, "name"));
        const summary = `Delete schedule ${scheduleDisplayName(schedule)} (${shortId(schedule.id)})`;
        return pendingConfirmation(runtime, summary, async () => {
          const resolved = await resolveSchedule(paseo, schedule.id);
          await callSchedules(() => paseo.schedules.delete(resolved.id));
          return clip(`Deleted schedule ${scheduleDisplayName(resolved)} (${shortId(resolved.id)}).`);
        });
      },
    },
    {
      name: "paseo_run_schedule_once",
      description:
        "Run a schedule once immediately, waiting up to 30 seconds for the run to end. Requires spoken confirmation. A failed run is reported with its status and error. Resolve by schedule ID, name or unique prefix.",
      parameters: {
        type: "object",
        properties: {
          name: { type: "string", description: "Schedule ID, name or unique prefix." },
        },
        required: ["name"],
      },
      execute: async (args) => {
        const schedule = await resolveSchedule(paseo, stringArg(args, "name"));
        const summary = `Run schedule ${scheduleDisplayName(schedule)} (${shortId(schedule.id)}) once now`;
        return pendingConfirmation(runtime, summary, async () => {
          const resolved = await resolveSchedule(paseo, schedule.id);
          let detail: ScheduleDetail;
          try {
            detail = await callSchedules(() =>
              paseo.schedules.runOnce(resolved.id, { timeoutMs: RUN_ONCE_TIMEOUT_MS }),
            );
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            if (/timed? ?out|timeout/i.test(message)) {
              return clip(
                `Run of schedule ${scheduleDisplayName(resolved)} (${shortId(resolved.id)}) timed out after ${RUN_ONCE_TIMEOUT_MS} ms. ` +
                  `Check paseo_schedule_logs for the run status.`,
              );
            }
            throw error;
          }
          const latest = [...detail.runs].sort((a, b) =>
            String(b.startedAt).localeCompare(String(a.startedAt)),
          )[0];
          if (!latest) {
            return clip(
              `Ran schedule ${scheduleDisplayName(resolved)} (${shortId(resolved.id)}), but the host returned no run record.`,
            );
          }
          const lines = [
            `Run of schedule ${scheduleDisplayName(resolved)} (${shortId(resolved.id)}): status=${latest.status}`,
            `Started: ${latest.startedAt} | Ended: ${latest.endedAt ?? "running"}`,
            `Agent: ${latest.agentId ? shortId(latest.agentId) : "none"}`,
          ];
          if (latest.error) lines.push(`Error: ${latest.error.slice(0, 500)}`);
          if (latest.output) {
            lines.push(`Output: ${String(latest.output).split(/\s+/).join(" ").slice(0, 500)}`);
          }
          return clip(lines.join("\n"));
        });
      },
    },
  ];
}
