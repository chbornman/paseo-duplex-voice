import {
  closeSession,
  createSession,
  listSessions,
  readRecent,
  sendMessage,
  sessionStatus,
  type WatchCondition,
} from "../paseo-tools";
import { numberArg, stringArg, type DuplexTool, type ToolRuntime } from "./types";

export function coreTools(runtime: ToolRuntime): DuplexTool[] {
  return [
    {
      name: "paseo_list_sessions",
      description:
        "List active Paseo work sessions with short ID, name, status and working directory.",
      parameters: { type: "object", properties: {} },
      execute: () => listSessions(runtime.paseo),
    },
    {
      name: "paseo_session_status",
      description: "Get the status of one Paseo work session.",
      parameters: {
        type: "object",
        properties: { target: { type: "string", description: "Session short ID or name." } },
        required: ["target"],
      },
      execute: (args) => sessionStatus(runtime.paseo, stringArg(args, "target")),
    },
    {
      name: "paseo_read_recent",
      description:
        "Read the last few user and assistant messages from one Paseo work session.",
      parameters: {
        type: "object",
        properties: {
          target: { type: "string", description: "Session short ID or name." },
          limit: { type: "integer", description: "Number of messages to return, 1 to 6." },
        },
        required: ["target"],
      },
      execute: (args) =>
        readRecent(runtime.paseo, stringArg(args, "target"), numberArg(args, "limit", 3)),
    },
    {
      name: "paseo_send_message",
      description: "Send a message to another Paseo work session.",
      parameters: {
        type: "object",
        properties: {
          target: { type: "string", description: "Session short ID or name." },
          message: { type: "string", description: "Message to send." },
          behavior: {
            type: "string",
            enum: ["steer", "queue", "interrupt"],
            description: "Delivery when the session is busy. Default steer.",
          },
        },
        required: ["target", "message"],
      },
      execute: (args) =>
        sendMessage(
          runtime.paseo,
          stringArg(args, "target"),
          stringArg(args, "message"),
          stringArg(args, "behavior"),
        ),
    },
    {
      name: "paseo_create_session",
      description: "Start a new Paseo work session.",
      parameters: {
        type: "object",
        properties: {
          prompt: { type: "string", description: "Initial task or message for the new session." },
          title: { type: "string", description: "Short title for the session." },
          project: {
            type: "string",
            description: "Project name or directory to start in. Defaults to the home directory.",
          },
        },
        required: ["prompt"],
      },
      execute: (args) =>
        createSession(
          runtime.paseo,
          stringArg(args, "prompt"),
          stringArg(args, "title"),
          stringArg(args, "project"),
        ),
    },
    {
      name: "paseo_close_session",
      description: "Close (archive) a Paseo work session. Stops it if running.",
      parameters: {
        type: "object",
        properties: { target: { type: "string", description: "Session short ID or name." } },
        required: ["target"],
      },
      execute: (args) => closeSession(runtime.paseo, stringArg(args, "target")),
    },
    {
      name: "voice_remember",
      description: "Save a durable note for future voice conversations.",
      parameters: {
        type: "object",
        properties: { text: { type: "string", description: "Fact or preference to remember." } },
        required: ["text"],
      },
      execute: async (args) => {
        const entry = await runtime.remember(stringArg(args, "text"));
        return `Remembered [${entry.id}]: ${entry.text}`;
      },
    },
    {
      name: "voice_recall",
      description: "Read remembered notes, optionally filtered by a keyword.",
      parameters: {
        type: "object",
        properties: { query: { type: "string", description: "Optional keyword filter." } },
      },
      execute: async (args) => {
        const query = stringArg(args, "query").trim().toLowerCase();
        const matches = runtime
          .memory()
          .filter(
            (entry) =>
              !query ||
              entry.text.toLowerCase().includes(query) ||
              entry.tags.some((tag) => tag.toLowerCase().includes(query)),
          )
          .slice(-20);
        if (matches.length === 0) return "No matching remembered notes.";
        return matches.map((entry) => `- [${entry.id}] ${entry.text}`).join("\n");
      },
    },
    {
      name: "voice_forget",
      description: "Delete one remembered note by its ID.",
      parameters: {
        type: "object",
        properties: { id: { type: "string", description: "Memory entry ID from voice_recall." } },
        required: ["id"],
      },
      execute: async (args) => {
        const id = stringArg(args, "id").trim();
        if (!id) throw new Error("memory id is empty");
        const removed = await runtime.forget(id);
        return removed ? `Forgot note ${id}.` : `No remembered note with id ${id}.`;
      },
    },
    {
      name: "voice_watch_session",
      description:
        "Watch a Paseo work session and notify the user when it sends an assistant message, finishes a turn, or becomes idle.",
      parameters: {
        type: "object",
        properties: {
          target: { type: "string", description: "Session short ID or name." },
          condition: {
            type: "string",
            enum: ["assistant_message", "turn_completed", "idle"],
            description: "What to wait for. Default turn_completed.",
          },
          note: { type: "string", description: "Optional note about what the user is waiting for." },
        },
        required: ["target"],
      },
      execute: async (args) => {
        const conditionRaw = stringArg(args, "condition") || "turn_completed";
        const condition: WatchCondition =
          conditionRaw === "assistant_message" || conditionRaw === "idle"
            ? conditionRaw
            : "turn_completed";
        const watcher = await runtime.createWatch(
          stringArg(args, "target"),
          condition,
          stringArg(args, "note"),
        );
        return `Watching ${watcher.targetName} (${watcher.targetId}) for ${watcher.condition}. Watch ID ${watcher.id}.`;
      },
    },
    {
      name: "voice_unwatch_session",
      description: "Cancel a Paseo session watch by its ID.",
      parameters: {
        type: "object",
        properties: { id: { type: "string", description: "Watcher ID from voice_watch_session." } },
        required: ["id"],
      },
      execute: async (args) => {
        const id = stringArg(args, "id").trim();
        if (!id) throw new Error("watcher id is empty");
        const removed = await runtime.cancelWatch(id);
        return removed ? `Cancelled watch ${id}.` : `No active watch with id ${id}.`;
      },
    },
    {
      name: "voice_confirm_action",
      description:
        "Run a pending action after the user explicitly agrees to its read-back summary. Only call this after the user says yes in response to the exact summary.",
      parameters: {
        type: "object",
        properties: {
          actionId: { type: "string", description: "Pending action ID from the tool result." },
          confirmation: {
            type: "string",
            description: "The user's affirmative answer, for example yes.",
          },
        },
        required: ["actionId", "confirmation"],
      },
      execute: async (args) => {
        const actionId = stringArg(args, "actionId").trim();
        if (!actionId) throw new Error("actionId is empty");
        return await runtime.confirmations.confirm(
          actionId,
          stringArg(args, "confirmation"),
        );
      },
    },
    {
      name: "voice_cancel_action",
      description: "Cancel a pending action that was waiting for user confirmation.",
      parameters: {
        type: "object",
        properties: {
          actionId: { type: "string", description: "Pending action ID to cancel." },
        },
        required: ["actionId"],
      },
      execute: async (args) => {
        const actionId = stringArg(args, "actionId").trim();
        if (!actionId) throw new Error("actionId is empty");
        return runtime.confirmations.cancel(actionId)
          ? `Cancelled pending action ${actionId}.`
          : `No pending action with id ${actionId}.`;
      },
    },
    {
      name: "voice_pending_actions",
      description: "List actions currently waiting for spoken confirmation.",
      parameters: { type: "object", properties: {} },
      execute: async () => {
        const pending = runtime.confirmations.list();
        if (pending.length === 0) return "No pending actions.";
        return pending
          .map(
            (item) =>
              `- ${item.id}: ${item.summary} (expires ${new Date(item.expiresAt).toISOString()})`,
          )
          .join("\n");
      },
    },
  ];
}
