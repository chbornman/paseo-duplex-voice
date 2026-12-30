import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

export const MAX_TOOL_OUTPUT_CHARS = 3000;
export const MAX_MEMORY_TEXT_CHARS = 2000;

export const memoryEntrySchema = z.object({
  id: z.string(),
  text: z.string(),
  tags: z.array(z.string()),
  createdAt: z.string(),
});

export type MemoryEntry = z.infer<typeof memoryEntrySchema>;

export const watcherConditionSchema = z.enum([
  "assistant_message",
  "turn_completed",
  "idle",
]);

export type WatcherCondition = z.infer<typeof watcherConditionSchema>;

export const watcherSchema = z.object({
  id: z.string(),
  targetId: z.string(),
  targetName: z.string(),
  condition: watcherConditionSchema,
  note: z.string(),
  createdAt: z.string(),
});

export type Watcher = z.infer<typeof watcherSchema>;

export const pendingEventSchema = z.object({
  id: z.string(),
  watcherId: z.string().nullable(),
  agentId: z.string().nullable(),
  agentName: z.string().nullable(),
  title: z.string(),
  body: z.string(),
  createdAt: z.string(),
  deliveredAt: z.string().nullable(),
});

export type PendingEvent = z.infer<typeof pendingEventSchema>;

export const voiceStyleSchema = z.enum(["concise", "detailed"]);

export const voiceStateSchema = z.object({
  status: z.enum(["stopped", "connecting", "listening", "speaking", "error"]),
  sessionId: z.string().nullable(),
  error: z.string().nullable(),
  voice: z.string(),
  voices: z.array(z.string()).default(["default"]),
  style: voiceStyleSchema,
  endpoint: z.string(),
  unitsSent: z.number().int().nonnegative(),
  pendingEvents: z.number().int().nonnegative(),
  memoryCount: z.number().int().nonnegative(),
  watcherCount: z.number().int().nonnegative(),
});

export type VoiceState = z.infer<typeof voiceStateSchema>;

export const voiceSnapshotSchema = z.object({
  state: voiceStateSchema,
  memory: z.array(memoryEntrySchema),
  watchers: z.array(watcherSchema),
  pending: z.array(pendingEventSchema),
});

export type VoiceSnapshot = z.infer<typeof voiceSnapshotSchema>;

const jsonEventSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("state"), state: voiceStateSchema }),
  z.object({ type: z.literal("transcript"), delta: z.string() }),
  z.object({
    type: z.literal("tool_call"),
    callId: z.string(),
    name: z.string(),
    arguments: z.string(),
  }),
  z.object({
    type: z.literal("tool_result"),
    callId: z.string(),
    name: z.string(),
    output: z.string(),
  }),
  z.object({ type: z.literal("memory"), items: z.array(memoryEntrySchema) }),
  z.object({ type: z.literal("watchers"), items: z.array(watcherSchema) }),
  z.object({ type: z.literal("event"), event: pendingEventSchema }),
  z.object({ type: z.literal("event_removed"), id: z.string() }),
  z.object({ type: z.literal("error"), message: z.string() }),
]);

export const voiceEventSchema = z.union([z.instanceof(Uint8Array), jsonEventSchema]);

export type VoiceJsonEvent = z.infer<typeof jsonEventSchema>;
export type VoiceEvent = z.infer<typeof voiceEventSchema>;

export const voiceSessionStartRpc = defineRpc({
  name: "voice.session.start",
  input: z.object({
    voice: z.string().min(1).max(80).optional(),
    style: voiceStyleSchema.optional(),
  }),
  output: voiceStateSchema,
});

export const voiceSessionStopRpc = defineRpc({
  name: "voice.session.stop",
  input: z.object({}),
  output: voiceStateSchema,
});

export const voiceAudioPushRpc = defineRpc({
  name: "voice.audio.push",
  input: z.object({
    sessionId: z.string(),
    // Plugin RPC arguments are JSON; binary values are only allowed as a whole RPC
    // input or subscription event, not nested inside an object.
    pcmBase64: z.string().min(1).max(200_000),
  }),
  output: z.object({
    accepted: z.boolean(),
    reason: z.string().optional(),
  }),
});

export const voiceSnapshotRpc = defineRpc({
  name: "voice.snapshot.get",
  input: z.object({}),
  output: voiceSnapshotSchema,
});

export const voiceMemoryRememberRpc = defineRpc({
  name: "voice.memory.remember",
  input: z.object({
    text: z.string().min(1).max(MAX_MEMORY_TEXT_CHARS),
    tags: z.array(z.string().min(1).max(40)).max(12).optional(),
  }),
  output: memoryEntrySchema,
});

export const voiceMemoryForgetRpc = defineRpc({
  name: "voice.memory.forget",
  input: z.object({ id: z.string().min(1) }),
  output: z.object({ removed: z.boolean() }),
});

export const voiceWatchCreateRpc = defineRpc({
  name: "voice.watch.create",
  input: z.object({
    target: z.string().min(1),
    condition: watcherConditionSchema.default("turn_completed"),
    note: z.string().max(500).optional(),
  }),
  output: watcherSchema,
});

export const voiceWatchCancelRpc = defineRpc({
  name: "voice.watch.cancel",
  input: z.object({ id: z.string().min(1) }),
  output: z.object({ removed: z.boolean() }),
});

export const voicePendingAckRpc = defineRpc({
  name: "voice.pending.ack",
  input: z.object({ id: z.string().min(1) }),
  output: z.object({ removed: z.boolean() }),
});

export const voiceEventsSubscription = defineSubscription({
  name: "voice.events",
  input: z.object({}),
  event: voiceEventSchema,
});
