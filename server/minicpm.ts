import { randomUUID } from "node:crypto";
import type { VoiceState } from "../shared/voice";
import { AUDIO_UNIT_BYTES, MAX_TOOL_OUTPUT_CHARS } from "../shared/voice";

const UNIT_BYTES = AUDIO_UNIT_BYTES;

export function buildAudioAppendEvent(
  unit: Uint8Array,
  seq: number,
  tStartMs: number,
): string {
  return JSON.stringify({
    type: "input_audio_buffer.append",
    event_id: `audio-${seq}`,
    audio: Buffer.from(unit).toString("base64"),
    sglang: { seq, t_start_ms: tStartMs },
  });
}

interface ControlEvent {
  type?: string;
  error?: unknown;
  [key: string]: unknown;
}

interface ControlWaiter {
  pred: (event: ControlEvent) => boolean;
  resolve: (event: ControlEvent) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export interface MiniCPMCallbacks {
  onStatus(status: VoiceState["status"], error?: string | null): void;
  onTranscript(delta: string): void;
  onAudio(pcm: Uint8Array): void;
  onToolCall(callId: string, name: string, args: string): void;
  onToolResult(callId: string, name: string, output: string): void;
}

export class MiniCPMSession {
  private ws: WebSocket | null = null;
  private readonly controlQueue: ControlEvent[] = [];
  private readonly controlWaiters: ControlWaiter[] = [];
  private unitDone: { resolve: () => void; reject: (error: Error) => void } | null = null;
  private pendingTools: Array<Promise<void>> = [];
  private closing = false;
  private status: VoiceState["status"] = "stopped";
  private lastError: string | null = null;
  private seq = 0;
  private tMs = 0;
  private unitHadAudio = false;
  readonly sessionId = `voice_${randomUUID().slice(0, 12)}`;
  unitsSent = 0;

  constructor(
    private readonly endpoint: string,
    private readonly postAudioInstructions: string,
    private readonly callbacks: MiniCPMCallbacks,
    private readonly executeTool: (name: string, args: Record<string, unknown>) => Promise<string>,
    private readonly voiceReferenceAudio?: { mediaType: string; dataBase64: string },
    private readonly sessionTools: unknown[] = [],
  ) {}

  private setStatus(status: VoiceState["status"], error?: string | null): void {
    if (status === this.status && (error ?? null) === this.lastError) return;
    this.status = status;
    this.lastError = error ?? (status === "error" ? this.lastError : null);
    this.callbacks.onStatus(status, this.lastError);
  }

  private enqueueControl(event: ControlEvent): void {
    const index = this.controlWaiters.findIndex((waiter) => waiter.pred(event));
    if (index === -1) {
      this.controlQueue.push(event);
      return;
    }
    const [waiter] = this.controlWaiters.splice(index, 1);
    clearTimeout(waiter.timer);
    waiter.resolve(event);
  }

  private rejectControl(error: Error): void {
    for (const waiter of this.controlWaiters.splice(0)) {
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
  }

  private waitForControl(pred: (event: ControlEvent) => boolean, timeoutMs: number): Promise<ControlEvent> {
    const index = this.controlQueue.findIndex(pred);
    if (index !== -1) return Promise.resolve(this.controlQueue.splice(index, 1)[0]);
    return new Promise((resolve, reject) => {
      const waiter: ControlWaiter = {
        pred,
        resolve,
        reject,
        timer: setTimeout(() => {
          const i = this.controlWaiters.indexOf(waiter);
          if (i !== -1) this.controlWaiters.splice(i, 1);
          reject(new Error("timed out waiting for MiniCPM control event"));
        }, timeoutMs),
      };
      this.controlWaiters.push(waiter);
    });
  }

  private errorMessage(event: ControlEvent): string {
    const error = event.error;
    if (typeof error === "string") return error;
    if (error && typeof error === "object") return JSON.stringify(error);
    return "MiniCPM server error";
  }

  private dispatch(event: ControlEvent): void {
    const type = event.type;
    if (!type) return;
    if (type === "session.created" || type === "session.updated") {
      this.enqueueControl(event);
      return;
    }
    if (type === "error") {
      const message = this.errorMessage(event);
      this.callbacks.onTranscript("");
      this.setStatus("error", message);
      if (this.unitDone) {
        const current = this.unitDone;
        this.unitDone = null;
        current.reject(new Error(message));
      }
      this.rejectControl(new Error(message));
      return;
    }
    if (type === "response.output_audio.delta") {
      const delta = typeof event.delta === "string" ? event.delta : "";
      if (delta) {
        this.callbacks.onAudio(new Uint8Array(Buffer.from(delta, "base64")));
        if (!this.unitHadAudio) {
          this.unitHadAudio = true;
          this.setStatus("speaking");
        }
      }
      return;
    }
    if (type === "response.output_text.delta" || type === "response.output_audio_transcript.delta") {
      const delta = typeof event.delta === "string" ? event.delta : "";
      if (delta) this.callbacks.onTranscript(delta);
      return;
    }
    if (type === "sglang.unit.decision") {
      if (event.is_listen === true) this.setStatus("listening");
      else if (event.is_listen === false) this.setStatus("speaking");
      return;
    }
    if (type === "response.function_call_arguments.done") {
      const callId = String(event.call_id ?? "");
      const name = String(event.name ?? "");
      const argsText = typeof event.arguments === "string" ? event.arguments : JSON.stringify(event.arguments ?? {});
      if (callId && name) {
        this.pendingTools.push(this.runToolCall(callId, name, argsText));
      }
      return;
    }
    if (type === "sglang.unit.done") {
      if (this.unitDone) {
        const current = this.unitDone;
        this.unitDone = null;
        current.resolve();
      }
      return;
    }
  }

  private async runToolCall(callId: string, name: string, argsText: string): Promise<void> {
    let args: Record<string, unknown> = {};
    try {
      const parsed = JSON.parse(argsText || "{}");
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        args = parsed as Record<string, unknown>;
      }
    } catch {
      args = {};
    }
    this.callbacks.onToolCall(callId, name, argsText);
    let output: string;
    try {
      output = await this.executeTool(name, args);
    } catch (error) {
      output = `Error: ${error instanceof Error ? error.message : String(error)}`;
    }
    output = String(output ?? "").trim();
    if (output.length > MAX_TOOL_OUTPUT_CHARS) {
      output = output.slice(0, MAX_TOOL_OUTPUT_CHARS - 3).trimEnd() + "...";
    }
    if (!output) output = "(no output)";
    this.callbacks.onToolResult(callId, name, output);
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(
        JSON.stringify({
          type: "conversation.item.create",
          event_id: `tool-${callId}`,
          item: { type: "function_call_output", call_id: callId, output },
        }),
      );
    }
  }

  async connect(): Promise<void> {
    if (this.ws) throw new Error("MiniCPM session is already active");
    this.closing = false;
    this.seq = 0;
    this.tMs = 0;
    this.unitsSent = 0;
    this.setStatus("connecting");
    const ws = new WebSocket(this.endpoint);
    this.ws = ws;

    ws.addEventListener("message", (event) => {
      if (this.ws !== ws) return;
      try {
        const data = typeof event.data === "string" ? event.data : Buffer.from(event.data as ArrayBuffer).toString("utf8");
        const parsed = JSON.parse(data) as ControlEvent;
        this.dispatch(parsed);
      } catch (error) {
        console.error("[paseo-duplex-voice] invalid MiniCPM message", error);
      }
    });
    ws.addEventListener("error", () => {
      if (this.ws === ws) {
        this.setStatus("error", "MiniCPM connection failed");
      }
    });
    ws.addEventListener("close", () => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.rejectControl(new Error("MiniCPM connection closed"));
      if (this.unitDone) {
        const current = this.unitDone;
        this.unitDone = null;
        current.reject(new Error("MiniCPM connection closed"));
      }
      if (!this.closing) {
        this.setStatus("error", "MiniCPM connection closed");
      } else {
        this.setStatus("stopped");
      }
    });

    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timed out connecting to MiniCPM")), 15000);
      ws.addEventListener("open", () => {
        clearTimeout(timer);
        resolve();
      });
      ws.addEventListener("error", () => {
        clearTimeout(timer);
        reject(new Error("MiniCPM connection failed"));
      });
    });

    await this.waitForControl((event) => event.type === "session.created", 15000);
    const session: Record<string, unknown> = {
      output_modalities: ["audio"],
      tools: this.sessionTools,
      sglang: {
        post_audio_instructions: this.postAudioInstructions,
        ...(this.voiceReferenceAudio
          ? {
              tts_reference_audio: {
                media_type: this.voiceReferenceAudio.mediaType,
                data: this.voiceReferenceAudio.dataBase64,
              },
            }
          : {}),
      },
    };
    ws.send(JSON.stringify({ type: "session.update", event_id: "cfg-1", session }));
    await this.waitForControl((event) => event.type === "session.updated", 60000);
    this.setStatus("listening");
  }

  async sendUnit(pcm: Uint8Array): Promise<void> {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) throw new Error("MiniCPM session is not open");
    const unit = new Uint8Array(UNIT_BYTES);
    unit.set(pcm.subarray(0, Math.min(pcm.byteLength, UNIT_BYTES)));
    this.unitHadAudio = false;
    const done = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.unitDone) this.unitDone = null;
        reject(new Error("timed out waiting for sglang.unit.done"));
      }, 180000);
      this.unitDone = {
        resolve: () => {
          clearTimeout(timer);
          resolve();
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      };
    });
    try {
      // One append carries the whole 1 s unit. SGLang-Omni accepts any PCM length whose
      // sequence and media time are contiguous; one frame per unit avoids 25 JSON envelopes
      // and 24 extra WebSocket frames each second. MiniCPM still requires base64 in its
      // text-only realtime protocol, so this is the protocol's minimum wire size.
      ws.send(buildAudioAppendEvent(unit, this.seq, this.tMs));
      this.seq += 1;
      this.tMs += 1000;
      this.unitsSent += 1;
      await done;
      if (this.pendingTools.length > 0) {
        await Promise.all(this.pendingTools.splice(0));
      }
      if (!this.unitHadAudio && this.status !== "error") {
        this.setStatus("listening");
      }
    } catch (error) {
      this.unitDone = null;
      throw error;
    }
  }

  injectText(text: string, role: "user" | "system" = "user"): boolean {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) return false;
    try {
      ws.send(
        JSON.stringify({
          type: "conversation.item.create",
          event_id: `inject-${randomUUID()}`,
          item: {
            type: "message",
            role,
            content: [{ type: "input_text", text }],
          },
        }),
      );
      return true;
    } catch {
      return false;
    }
  }

  async close(): Promise<void> {
    this.closing = true;
    const ws = this.ws;
    this.ws = null;
    this.rejectControl(new Error("MiniCPM session closed"));
    if (this.unitDone) {
      const current = this.unitDone;
      this.unitDone = null;
      current.reject(new Error("MiniCPM session closed"));
    }
    if (this.pendingTools.length > 0) {
      await Promise.allSettled(this.pendingTools.splice(0));
    }
    if (ws) {
      try {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: "session.close", event_id: "close-1" }));
        }
      } catch {
        // ignore
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 1500);
        ws.addEventListener("close", () => {
          clearTimeout(timer);
          resolve();
        });
        try {
          ws.close();
        } catch {
          clearTimeout(timer);
          resolve();
        }
      });
    }
    this.setStatus("stopped");
  }
}
