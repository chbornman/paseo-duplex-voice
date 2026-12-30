import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

export const MAX_TOOL_OUTPUT_CHARS = 3000;
export const MAX_MEMORY_TEXT_CHARS = 2000;
export const DEFAULT_ENDPOINT = "ws://127.0.0.1:8000/v1/realtime";
export const AUDIO_UNIT_BYTES = 32000;

/**
 * Audio push wire layout: [sessionId length u8][sessionId ASCII][flags u8][PCM16LE bytes].
 * Flag bit 0 means the client is muted: the server expands the unit to silence locally, so a
 * muted client sends only this header instead of a 32 KB PCM unit. The header is 20 bytes for
 * the generated `voice_...` session ids.
 */
export const AUDIO_PUSH_FLAG_SILENT = 1;
export const MAX_AUDIO_PUSH_SESSION_ID_CHARS = 64;
export const MAX_AUDIO_PUSH_BYTES = AUDIO_UNIT_BYTES + 2 + MAX_AUDIO_PUSH_SESSION_ID_CHARS;

export function encodeAudioPush(input: {
  sessionId: string;
  pcm?: Uint8Array;
  silent?: boolean;
}): Uint8Array {
  const sessionId = input.sessionId;
  if (
    sessionId.length === 0 ||
    sessionId.length > MAX_AUDIO_PUSH_SESSION_ID_CHARS ||
    !/^[\x21-\x7e]+$/.test(sessionId)
  ) {
    throw new Error("invalid audio push session id");
  }
  const silent = input.silent === true;
  const pcm = input.pcm;
  if (silent) {
    if (pcm && pcm.byteLength > 0) throw new Error("silent audio push must not carry PCM");
  } else if (!pcm || pcm.byteLength === 0) {
    throw new Error("audio push PCM is empty");
  } else if (pcm.byteLength > AUDIO_UNIT_BYTES) {
    throw new Error("audio push PCM exceeds one unit");
  }
  const payload = new Uint8Array(2 + sessionId.length + (silent ? 0 : (pcm?.byteLength ?? 0)));
  payload[0] = sessionId.length;
  for (let index = 0; index < sessionId.length; index += 1) {
    payload[1 + index] = sessionId.charCodeAt(index);
  }
  payload[1 + sessionId.length] = silent ? AUDIO_PUSH_FLAG_SILENT : 0;
  if (!silent && pcm) payload.set(pcm, 2 + sessionId.length);
  return payload;
}

export function decodeAudioPush(payload: Uint8Array): {
  sessionId: string;
  silent: boolean;
  pcm: Uint8Array | null;
} {
  if (payload.byteLength < 2) throw new Error("audio push payload is too short");
  if (payload.byteLength > MAX_AUDIO_PUSH_BYTES) throw new Error("audio push payload is too large");
  const sessionLength = payload[0];
  if (sessionLength === 0) throw new Error("audio push session id is empty");
  if (sessionLength > MAX_AUDIO_PUSH_SESSION_ID_CHARS) {
    throw new Error("audio push session id is too long");
  }
  if (payload.byteLength < 2 + sessionLength) throw new Error("audio push payload is truncated");
  let sessionId = "";
  for (let index = 0; index < sessionLength; index += 1) {
    const code = payload[1 + index];
    if (code < 0x21 || code > 0x7e) throw new Error("audio push session id is invalid");
    sessionId += String.fromCharCode(code);
  }
  const flags = payload[1 + sessionLength];
  if ((flags & ~AUDIO_PUSH_FLAG_SILENT) !== 0) throw new Error("audio push flags are invalid");
  const silent = (flags & AUDIO_PUSH_FLAG_SILENT) !== 0;
  const pcm = payload.subarray(2 + sessionLength);
  if (silent) {
    if (pcm.byteLength !== 0) throw new Error("silent audio push must not carry PCM");
    return { sessionId, silent: true, pcm: null };
  }
  if (pcm.byteLength === 0) throw new Error("audio push PCM is empty");
  if (pcm.byteLength > AUDIO_UNIT_BYTES) throw new Error("audio push PCM exceeds one unit");
  if (pcm.byteLength % 2 !== 0) throw new Error("audio push PCM must be whole PCM16 samples");
  return { sessionId, silent: false, pcm };
}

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

export const navigationCommandSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("openAgent"),
    agentId: z.string().min(1),
    workspaceId: z.string().min(1).optional(),
    serverId: z.string().optional(),
  }),
  z.object({
    type: z.literal("openWorkspace"),
    workspaceId: z.string().min(1),
    serverId: z.string().optional(),
  }),
  z.object({
    type: z.literal("openTerminal"),
    workspaceId: z.string().min(1),
    terminalId: z.string().min(1),
    serverId: z.string().optional(),
  }),
  z.object({
    type: z.literal("openPanel"),
    workspaceId: z.string().min(1),
    panelId: z.string().min(1),
    params: z.record(z.string(), z.union([z.string(), z.number()])).optional(),
    serverId: z.string().optional(),
  }),
  z.object({
    type: z.literal("openScreen"),
    screenId: z.string().min(1),
    params: z.record(z.string(), z.string()).optional(),
  }),
  z.object({
    type: z.literal("openSettings"),
    screenId: z.string().min(1),
  }),
]);

export type NavigationCommand = z.infer<typeof navigationCommandSchema>;

export const voiceStateSchema = z.object({
  status: z.enum(["stopped", "connecting", "listening", "speaking", "error"]),
  sessionId: z.string().nullable(),
  error: z.string().nullable(),
  voice: z.string(),
  voices: z.array(z.string()).default(["default"]),
  style: voiceStyleSchema,
  endpoint: z.string(),
  endpointDefault: z.string(),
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
  z.object({
    type: z.literal("command"),
    commandId: z.string(),
    command: navigationCommandSchema,
  }),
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
  // A whole RPC input may be a Uint8Array: Paseo carries it as a binary plugin frame, avoiding
  // JSON and base64 overhead on the microphone path. decodeAudioPush handles the header.
  input: z
    .instanceof(Uint8Array)
    .refine((bytes) => bytes.byteLength <= MAX_AUDIO_PUSH_BYTES, "audio push payload is too large"),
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

export const voiceCommandResultRpc = defineRpc({
  name: "voice.command.result",
  input: z.object({
    commandId: z.string().min(1),
    ok: z.boolean(),
    error: z.string().max(500).optional(),
  }),
  output: z.object({ accepted: z.boolean() }),
});

export const voiceEventsSubscription = defineSubscription({
  name: "voice.events",
  input: z.object({}),
  event: voiceEventSchema,
});
