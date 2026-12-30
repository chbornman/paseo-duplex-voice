import { MAX_TOOL_OUTPUT_CHARS } from "../../shared/voice";
import { resolveAgent, type PaseoApi } from "../paseo-tools";
import { stringArg, type DuplexTool, type ToolRuntime } from "./types";

type ResolvedAgent = Awaited<ReturnType<typeof resolveAgent>>;
type AgentHandle = ReturnType<PaseoApi["agents"]["ref"]>;
type AgentSnapshot = ResolvedAgent["agent"];

function clip(text: string, limit = MAX_TOOL_OUTPUT_CHARS): string {
  const value = String(text ?? "").trim();
  if (value.length <= limit) return value;
  return value.slice(0, limit - 3).trimEnd() + "...";
}

function shortId(id: string): string {
  return id.slice(0, 7);
}

function displayName(agent: AgentSnapshot): string {
  return String(agent.title ?? "(untitled)").split(/\s+/).join(" ") || "(untitled)";
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// Refresh the agent snapshot when the daemon answers; the list snapshot from
// resolveAgent is enough when refresh fails, so callers keep working.
async function refreshedAgent(handle: AgentHandle, fallback: AgentSnapshot): Promise<AgentSnapshot> {
  try {
    const refreshed = await handle.refresh();
    if (refreshed?.agent) return refreshed.agent as AgentSnapshot;
  } catch {
    // Fall back to the list snapshot.
  }
  return fallback;
}

function pendingConfirmationMessage(
  pending: { id: string; summary: string },
): string {
  return (
    `Pending confirmation: ${pending.summary}\n` +
    `Action ID: ${pending.id}\n` +
    "Read this back and ask the user to confirm. Call voice_confirm_action with this action ID only after the user says yes."
  );
}

function requestConfirmation(
  runtime: ToolRuntime,
  summary: string,
  run: () => Promise<string>,
): string {
  return pendingConfirmationMessage(runtime.confirmations.request({ summary, run }));
}

function targetParam() {
  return { type: "string", description: "Session short ID or name." };
}

function messageIdParam() {
  return {
    type: "string",
    description: "Queued message ID from paseo_list_queue. Never guess it.",
  };
}

export function agentTools(runtime: ToolRuntime): DuplexTool[] {
  return [
    {
      name: "paseo_list_todos",
      description:
        "Read the latest todo list for one Paseo session. Read-only; todos are set by the session itself.",
      parameters: {
        type: "object",
        properties: { target: targetParam() },
        required: ["target"],
      },
      execute: async (args) => {
        const { agent, handle } = await resolveAgent(runtime.paseo, stringArg(args, "target"));
        const page = await handle.timeline.refetch({ direction: "tail", limit: 80 });
        let lastTodo: Array<Record<string, unknown>> | null = null;
        for (const entry of page.entries ?? []) {
          const item = entry.item as Record<string, unknown> | null | undefined;
          if (item?.type === "todo" && Array.isArray(item.items)) {
            lastTodo = item.items as Array<Record<string, unknown>>;
          }
        }
        const header = `Todos for ${displayName(agent)} (${shortId(agent.id)}):`;
        if (!lastTodo) return clip(`${header}\nNo todo list found in recent history.`);
        if (lastTodo.length === 0) return clip(`${header}\nThe todo list is empty.`);
        const counts = { completed: 0, in_progress: 0, pending: 0 };
        const lines = [header];
        for (const raw of lastTodo) {
          const status =
            raw.status === "completed" || raw.status === "in_progress" || raw.status === "pending"
              ? raw.status
              : raw.completed === true
                ? "completed"
                : "pending";
          counts[status] += 1;
          const text = String(raw.text ?? "").split(/\s+/).join(" ").trim() || "(no text)";
          let line = `- [${status}] ${text}`;
          if (typeof raw.activeForm === "string" && raw.activeForm.trim()) {
            line += ` | activeForm: ${raw.activeForm.trim()}`;
          }
          if (typeof raw.id === "string" && raw.id.trim()) line += ` | id: ${raw.id.trim()}`;
          lines.push(line);
        }
        lines.push(
          `Counts: ${counts.completed} completed, ${counts.in_progress} in progress, ${counts.pending} pending (${lastTodo.length} total).`,
        );
        return clip(lines.join("\n"));
      },
    },
    {
      name: "paseo_list_queue",
      description: "List messages queued behind a running Paseo session, with their IDs.",
      parameters: {
        type: "object",
        properties: { target: targetParam() },
        required: ["target"],
      },
      execute: async (args) => {
        const { agent, handle } = await resolveAgent(runtime.paseo, stringArg(args, "target"));
        const header = `Queued messages for ${displayName(agent)} (${shortId(agent.id)}):`;
        try {
          const state = await handle.queue.list();
          const items = state?.items ?? [];
          if (items.length === 0) return clip(`${header}\nNo queued messages.${state?.held ? " Queue is held." : ""}`);
          const lines = [
            `${header} ${items.length} queued.${state?.held ? " Queue is held." : ""}`,
          ];
          for (const item of items) {
            const text = String(item.text ?? "").split(/\s+/).join(" ").trim();
            const shown = text.length > 200 ? text.slice(0, 197).trimEnd() + "..." : text;
            lines.push(`- ${item.id} | ${shown || "(no text)"} | enqueued ${item.enqueuedAt ?? "?"}`);
          }
          return clip(lines.join("\n"));
        } catch (error) {
          return clip(`${header}\nQueued messages unavailable: ${errorMessage(error)}`);
        }
      },
    },
    {
      name: "paseo_withdraw_queued_message",
      description:
        "Remove one queued message from a Paseo session. Needs confirmation; use the exact message ID from paseo_list_queue.",
      parameters: {
        type: "object",
        properties: { target: targetParam(), messageId: messageIdParam() },
        required: ["target", "messageId"],
      },
      execute: async (args) => {
        const messageId = stringArg(args, "messageId").trim();
        if (!messageId) throw new Error("messageId is required; list the queue first");
        const { agent, handle } = await resolveAgent(runtime.paseo, stringArg(args, "target"));
        return requestConfirmation(
          runtime,
          `Withdraw queued message ${messageId} from ${displayName(agent)} (${shortId(agent.id)})`,
          async () => {
            const result = await handle.queue.withdraw(messageId);
            if (result?.withdrawn) {
              return `Withdrew queued message ${messageId} from ${displayName(agent)} (${shortId(agent.id)}).`;
            }
            return `Queued message ${messageId} was not withdrawn (${result?.reason ?? "unknown reason"}).`;
          },
        );
      },
    },
    {
      name: "paseo_promote_queued_message",
      description:
        "Move one queued message to the front of a Paseo session. Needs confirmation and an explicit activeTurnBehavior; use the exact message ID from paseo_list_queue.",
      parameters: {
        type: "object",
        properties: {
          target: targetParam(),
          messageId: messageIdParam(),
          activeTurnBehavior: {
            type: "string",
            enum: ["interrupt", "steer"],
            description: "interrupt stops the running turn; steer inserts the message into it.",
          },
        },
        required: ["target", "messageId", "activeTurnBehavior"],
      },
      execute: async (args) => {
        const messageId = stringArg(args, "messageId").trim();
        if (!messageId) throw new Error("messageId is required; list the queue first");
        const behaviorRaw = stringArg(args, "activeTurnBehavior").trim();
        if (behaviorRaw !== "interrupt" && behaviorRaw !== "steer") {
          throw new Error("activeTurnBehavior is required and must be 'interrupt' or 'steer'");
        }
        const behavior = behaviorRaw;
        const { agent, handle } = await resolveAgent(runtime.paseo, stringArg(args, "target"));
        return requestConfirmation(
          runtime,
          `Promote queued message ${messageId} for ${displayName(agent)} (${shortId(agent.id)}) with activeTurnBehavior ${behavior}`,
          async () => {
            const result = await handle.queue.promote(messageId, behavior);
            if (result?.promoted) {
              return `Promoted queued message ${messageId} for ${displayName(agent)} (${shortId(agent.id)}) with ${behavior}.`;
            }
            return `Queued message ${messageId} was not promoted (${result?.reason ?? "unknown reason"}).`;
          },
        );
      },
    },
    {
      name: "paseo_cancel_session",
      description:
        "Cancel the running turn of a Paseo session. Needs confirmation when the session is running; queued messages survive.",
      parameters: {
        type: "object",
        properties: { target: targetParam() },
        required: ["target"],
      },
      execute: async (args) => {
        const { agent, handle } = await resolveAgent(runtime.paseo, stringArg(args, "target"));
        const current = await refreshedAgent(handle, agent);
        if (current.status !== "running") {
          return `${displayName(current)} (${shortId(current.id)}) is not running (status=${current.status}); no turn to cancel.`;
        }
        return requestConfirmation(
          runtime,
          `Cancel the running turn for ${displayName(current)} (${shortId(current.id)})`,
          async () => {
            await handle.cancel();
            return `Cancelled the running turn for ${displayName(current)} (${shortId(current.id)}).`;
          },
        );
      },
    },
    {
      name: "paseo_rename_session",
      description: "Rename a Paseo session. Simple metadata change; applies immediately.",
      parameters: {
        type: "object",
        properties: {
          target: targetParam(),
          title: { type: "string", description: "New session title." },
        },
        required: ["target", "title"],
      },
      execute: async (args) => {
        const title = stringArg(args, "title").trim();
        if (!title) throw new Error("title is empty");
        const { agent, handle } = await resolveAgent(runtime.paseo, stringArg(args, "target"));
        await handle.update({ title: title.slice(0, 120) });
        return `Renamed session ${shortId(agent.id)} to '${title}'.`;
      },
    },
    {
      name: "paseo_set_session_labels",
      description:
        "Set labels on a Paseo session. Labels are merged onto the session; applies immediately.",
      parameters: {
        type: "object",
        properties: {
          target: targetParam(),
          labels: {
            type: "object",
            description: "Label key/value pairs, both strings.",
            additionalProperties: { type: "string" },
          },
        },
        required: ["target", "labels"],
      },
      execute: async (args) => {
        const raw = args.labels;
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
          throw new Error("labels must be an object of string to string");
        }
        const labels: Record<string, string> = {};
        for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
          const cleanKey = key.trim();
          if (!cleanKey) throw new Error("labels must not have empty keys");
          if (typeof value !== "string") {
            throw new Error(`label '${key}' must be a string`);
          }
          labels[cleanKey] = value;
        }
        if (Object.keys(labels).length === 0) throw new Error("labels must not be empty");
        const { agent, handle } = await resolveAgent(runtime.paseo, stringArg(args, "target"));
        await handle.update({ labels });
        return `Set labels on ${displayName(agent)} (${shortId(agent.id)}): ${Object.entries(labels)
          .map(([key, value]) => `${key}=${value}`)
          .join(", ")}.`;
      },
    },
    {
      name: "paseo_apply_session_config",
      description:
        "Change a Paseo session's model, mode, or thinking option. Needs confirmation. At least one field is required.",
      parameters: {
        type: "object",
        properties: {
          target: targetParam(),
          model: { type: "string", description: "Model ID." },
          modeId: { type: "string", description: "Mode ID from the session's available modes." },
          thinkingOptionId: { type: "string", description: "Thinking option ID." },
        },
        required: ["target"],
      },
      execute: async (args) => {
        const model = stringArg(args, "model").trim();
        const modeId = stringArg(args, "modeId").trim();
        const thinkingOptionId = stringArg(args, "thinkingOptionId").trim();
        if (!model && !modeId && !thinkingOptionId) {
          throw new Error("at least one of model, modeId, or thinkingOptionId is required");
        }
        const { agent, handle } = await resolveAgent(runtime.paseo, stringArg(args, "target"));
        const current = await refreshedAgent(handle, agent);
        if (modeId) {
          const modes = current.availableModes ?? [];
          if (modes.length > 0 && !modes.some((mode) => mode.id === modeId)) {
            throw new Error(
              `mode '${modeId}' is not available for ${displayName(current)} (${shortId(current.id)}); available: ${modes.map((mode) => mode.id).join(", ")}`,
            );
          }
        }
        const patch: Record<string, string> = {};
        if (model) patch.model = model;
        if (modeId) patch.modeId = modeId;
        if (thinkingOptionId) patch.thinkingOptionId = thinkingOptionId;
        const changes = Object.entries(patch)
          .map(([key, value]) => `${key}=${value}`)
          .join(", ");
        return requestConfirmation(
          runtime,
          `Apply config to ${displayName(current)} (${shortId(current.id)}): ${changes}`,
          async () => {
            const result = await handle.applyConfig(patch, {
              ...(current.provider ? { expectedProvider: current.provider } : {}),
            });
            let text = `Applied config to ${displayName(current)} (${shortId(current.id)}): ${changes}.`;
            if (result?.notice?.message) {
              text += ` Provider notice (${result.notice.type}): ${result.notice.message}`;
            }
            return clip(text);
          },
        );
      },
    },
    {
      name: "paseo_switch_session_provider",
      description:
        "Switch a Paseo session to another provider. Needs confirmation. Defaults to refusing while a turn runs; interrupt only when explicitly asked. Refused while permissions are pending.",
      parameters: {
        type: "object",
        properties: {
          target: targetParam(),
          provider: { type: "string", description: "Provider ID to switch to." },
          model: { type: "string", description: "Model ID for the new provider." },
          modeId: { type: "string", description: "Mode ID for the new provider." },
          thinkingOptionId: { type: "string", description: "Thinking option ID for the new provider." },
          activeTurnBehavior: {
            type: "string",
            enum: ["reject", "interrupt"],
            description: "Default reject. interrupt stops a running turn.",
          },
        },
        required: ["target", "provider"],
      },
      execute: async (args) => {
        const provider = stringArg(args, "provider").trim();
        if (!provider) throw new Error("provider is empty");
        const behaviorRaw = stringArg(args, "activeTurnBehavior").trim();
        if (behaviorRaw && behaviorRaw !== "reject" && behaviorRaw !== "interrupt") {
          throw new Error("activeTurnBehavior must be 'reject' or 'interrupt'");
        }
        const behavior = behaviorRaw === "interrupt" ? "interrupt" : "reject";
        const model = stringArg(args, "model").trim();
        const modeId = stringArg(args, "modeId").trim();
        const thinkingOptionId = stringArg(args, "thinkingOptionId").trim();
        const { agent, handle } = await resolveAgent(runtime.paseo, stringArg(args, "target"));
        const current = await refreshedAgent(handle, agent);
        if ((current.pendingPermissions ?? []).length > 0) {
          throw new Error(
            `cannot switch provider for ${displayName(current)} (${shortId(current.id)}): ${current.pendingPermissions.length} permission(s) are pending`,
          );
        }
        const options: {
          provider: string;
          activeTurnBehavior: "reject" | "interrupt";
          model?: string;
          modeId?: string;
          thinkingOptionId?: string;
        } = { provider, activeTurnBehavior: behavior };
        if (model) options.model = model;
        if (modeId) options.modeId = modeId;
        if (thinkingOptionId) options.thinkingOptionId = thinkingOptionId;
        const details = Object.entries(options)
          .map(([key, value]) => `${key}=${value}`)
          .join(", ");
        return requestConfirmation(
          runtime,
          `Switch ${displayName(current)} (${shortId(current.id)}) to provider ${provider} (${details})`,
          async () => {
            const result = await handle.switchProvider(options);
            const switched = result?.agent;
            return `Switched ${displayName(current)} (${shortId(current.id)}) to provider ${provider}${switched?.model ? ` / ${switched.model}` : ""}.`;
          },
        );
      },
    },
    {
      name: "paseo_list_background_work",
      description: "List background work running inside one Paseo session. Read-only.",
      parameters: {
        type: "object",
        properties: { target: targetParam() },
        required: ["target"],
      },
      execute: async (args) => {
        const { agent, handle } = await resolveAgent(runtime.paseo, stringArg(args, "target"));
        const header = `Background work for ${displayName(agent)} (${shortId(agent.id)}):`;
        try {
          const items = (await handle.backgroundWork.list()) ?? [];
          if (items.length === 0) return clip(`${header}\nNo background work running.`);
          const lines = [`${header} ${items.length} item(s):`];
          for (const item of items) {
            const label = item.description ?? item.command ?? "(no description)";
            lines.push(
              `- ${item.id} | ${item.kind} | ${String(label).split(/\s+/).join(" ").slice(0, 160)} | started ${item.startedAt ?? "?"}`,
            );
          }
          return clip(lines.join("\n"));
        } catch (error) {
          return clip(`${header}\nBackground work unavailable: ${errorMessage(error)}`);
        }
      },
    },
    {
      name: "paseo_list_subagents",
      description:
        "List provider subagents running inside one Paseo session. Read-only; not Paseo child sessions.",
      parameters: {
        type: "object",
        properties: {
          target: targetParam(),
          includeArchived: {
            type: "boolean",
            description: "Include archived subagents. Default false.",
          },
        },
        required: ["target"],
      },
      execute: async (args) => {
        const { agent, handle } = await resolveAgent(runtime.paseo, stringArg(args, "target"));
        const header = `Subagents for ${displayName(agent)} (${shortId(agent.id)}):`;
        try {
          const result = await handle.providerSubagents.list({
            includeArchived: args.includeArchived === true,
          });
          const subagents = result?.subagents ?? [];
          if (subagents.length === 0) return clip(`${header}\nNo subagents found.`);
          const lines = [`${header} ${subagents.length} subagent(s):`];
          for (const subagent of subagents) {
            const label = subagent.title ?? subagent.subtitle ?? subagent.description ?? "(untitled)";
            lines.push(
              `- ${subagent.id} | ${subagent.status} | ${String(label).split(/\s+/).join(" ").slice(0, 120)} | provider=${subagent.provider}${subagent.archivedAt ? " | archived" : ""}`,
            );
          }
          return clip(lines.join("\n"));
        } catch (error) {
          return clip(`${header}\nSubagents unavailable: ${errorMessage(error)}`);
        }
      },
    },
  ];
}
