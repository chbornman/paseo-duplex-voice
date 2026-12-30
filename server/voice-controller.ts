import { promises as fs } from "node:fs";
import path from "node:path";
import type { PluginServerContext, PluginSettings } from "@getpaseo/plugin/server";
import { duplexSettings } from "../shared/settings";
import { DEFAULT_ENDPOINT } from "../shared/voice";
import type {
  MemoryEntry,
  PendingEvent,
  VoiceEvent,
  VoiceJsonEvent,
  VoiceSnapshot,
  VoiceState,
} from "../shared/voice";
import { buildPostAudioInstructions, type PaseoApi, type WatchCondition } from "./paseo-tools";
import { ConfirmationManager } from "./confirmations";
import { MiniCPMSession } from "./minicpm";
import { NavigationBridge } from "./navigation-bridge";
import { VoiceStore } from "./store";
import { agentTools } from "./tools/agents";
import { automationTools } from "./tools/automation";
import { coreTools } from "./tools/core";
import { navigationTools } from "./tools/navigation";
import { questionTools } from "./tools/questions";
import { ToolRegistry } from "./tools/registry";
import { terminalTools } from "./tools/terminals";
import type { ToolRuntime } from "./tools/types";
import { WatcherManager } from "./watchers";

type Subscriber = (event: VoiceEvent) => void;

export class VoiceController {
  private readonly store: VoiceStore;
  private endpointSetting = "";
  private settingsCleanup: (() => void) | null = null;
  private readonly paseo: PaseoApi;
  private readonly watchers: WatcherManager;
  private readonly confirmations = new ConfirmationManager();
  private readonly navigation: NavigationBridge;
  private readonly tools = new ToolRegistry();
  private readonly runtime: ToolRuntime;
  private readonly subscribers = new Set<Subscriber>();
  private session: MiniCPMSession | null = null;
  private status: VoiceState["status"] = "stopped";
  private error: string | null = null;
  private voices: string[] = ["default"];
  private readonly unitQueue: Uint8Array[] = [];
  private pumping = false;

  private log(type: string, data: Record<string, unknown> = {}): void {
    console.log(`[duplex] ${JSON.stringify({ type, at: new Date().toISOString(), ...data })}`);
  }

  constructor(
    private readonly server: PluginServerContext,
    private readonly settings: PluginSettings<typeof duplexSettings.schema>,
  ) {
    this.store = new VoiceStore(server.dataDir);
    this.paseo = server.paseo;
    this.watchers = new WatcherManager(this.store, this.paseo, (watcher) => this.handleWatcherFired(watcher));
    this.navigation = new NavigationBridge(
      (commandId, command) => this.emitJson({ type: "command", commandId, command }),
      () => this.subscribers.size > 0,
    );
    this.runtime = {
      paseo: this.paseo,
      confirmations: this.confirmations,
      navigation: this.navigation,
      remember: (text, tags) => this.remember(text, tags),
      forget: (id) => this.forget(id),
      createWatch: (target, condition, note) => this.createWatch(target, condition, note),
      cancelWatch: (id) => this.cancelWatch(id),
      memory: () => this.store.memory(),
      broadcastState: () => this.broadcastState(),
    };
    this.tools.register([
      ...coreTools(this.runtime),
      ...agentTools(this.runtime),
      ...questionTools(this.runtime),
      ...navigationTools(this.runtime),
      ...automationTools(this.runtime),
      ...terminalTools(this.runtime),
    ]);
  }

  async init(): Promise<void> {
    await this.store.load();
    await this.refreshVoices();
    const current = await this.settings.read();
    if (current.status === "ready") {
      this.endpointSetting = current.values.endpoint.trim();
    }
    this.settingsCleanup = this.settings.subscribe((next) => {
      if (next.status !== "ready") return;
      const endpoint = next.values.endpoint.trim();
      if (endpoint === this.endpointSetting) return;
      this.endpointSetting = endpoint;
      this.broadcastState();
    });
    await this.watchers.restore();
  }

  private async refreshVoices(): Promise<void> {
    const voices = ["default"];
    try {
      const dir = path.join(this.server.dataDir, "voices");
      const entries = await fs.readdir(dir, { withFileTypes: true });
      const names = entries
        .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith(".wav"))
        .map((entry) => entry.name.slice(0, -4).replace(/[^a-zA-Z0-9_-]/g, ""))
        .filter((name) => name.length > 0 && name !== "default")
        .sort((left, right) => left.localeCompare(right));
      voices.push(...new Set(names));
    } catch {
      // No voices folder yet: the server's default reference voice is always available.
    }
    this.voices = voices;
  }

  async cleanup(): Promise<void> {
    await this.stop();
    this.navigation.dispose();
    this.confirmations.clear();
    this.settingsCleanup?.();
    this.settingsCleanup = null;
    await this.watchers.cleanup();
    this.subscribers.clear();
  }

  private defaultEndpoint(): string {
    return process.env.PASEO_DUPLEX_VOICE_ENDPOINT?.trim() || DEFAULT_ENDPOINT;
  }

  private effectiveEndpoint(): string {
    return this.endpointSetting || this.defaultEndpoint();
  }

  getState(): VoiceState {
    const prefs = this.store.preferences();
    const counts = this.store.summaryCounts();
    return {
      status: this.status,
      sessionId: this.session?.sessionId ?? null,
      error: this.error,
      voice: prefs.voice,
      voices: [...this.voices],
      style: prefs.style,
      endpoint: this.effectiveEndpoint(),
      endpointDefault: this.defaultEndpoint(),
      unitsSent: this.session?.unitsSent ?? 0,
      pendingEvents: counts.pendingEvents,
      memoryCount: counts.memoryCount,
      watcherCount: counts.watcherCount,
    };
  }

  snapshot(): VoiceSnapshot {
    return {
      state: this.getState(),
      memory: this.store.memory(),
      watchers: this.store.watchers(),
      pending: this.store.pending(),
    };
  }

  async remember(text: string, tags: string[] = []): Promise<MemoryEntry> {
    const clean = text.trim();
    if (!clean) throw new Error("memory text is empty");
    if (clean.length > 2000) throw new Error("memory text is too long (maximum 2000 characters)");
    const entry = await this.store.remember(clean, tags);
    this.emitMemory();
    this.broadcastState();
    return entry;
  }

  async forget(id: string): Promise<boolean> {
    const removed = await this.store.forget(id);
    if (removed) {
      this.emitMemory();
      this.broadcastState();
    }
    return removed;
  }

  async createWatch(target: string, condition: WatchCondition, note: string) {
    const watcher = await this.watchers.create(target, condition, note);
    this.emitWatchers();
    this.broadcastState();
    return watcher;
  }

  async cancelWatch(id: string): Promise<boolean> {
    const removed = await this.watchers.cancel(id);
    if (removed) {
      this.emitWatchers();
      this.broadcastState();
    }
    return removed;
  }

  async ackPending(id: string): Promise<boolean> {
    const removed = await this.store.ackPending(id);
    if (removed) {
      this.emitJson({ type: "event_removed", id });
      this.broadcastState();
    }
    return removed;
  }

  subscribe(listener: Subscriber): () => void {
    this.subscribers.add(listener);
    try {
      listener({ type: "state", state: this.getState() });
      listener({ type: "memory", items: this.store.memory() });
      listener({ type: "watchers", items: this.store.watchers() });
      for (const event of this.store.pending()) listener({ type: "event", event });
    } catch (error) {
      console.error("[paseo-duplex-voice] subscriber snapshot failed", error);
    }
    return () => {
      this.subscribers.delete(listener);
    };
  }

  private emit(event: VoiceEvent): void {
    for (const listener of [...this.subscribers]) {
      try {
        listener(event);
      } catch (error) {
        console.error("[paseo-duplex-voice] subscriber failed", error);
      }
    }
  }

  private emitJson(event: VoiceJsonEvent): void {
    this.emit(event);
  }

  private broadcastState(): void {
    this.emitJson({ type: "state", state: this.getState() });
  }

  private emitMemory(): void {
    this.emitJson({ type: "memory", items: this.store.memory() });
  }

  private emitWatchers(): void {
    this.emitJson({ type: "watchers", items: this.store.watchers() });
  }

  private setStatus(status: VoiceState["status"], error: string | null = null): void {
    if (status === this.status && error === this.error) return;
    this.status = status;
    this.error = status === "error" ? error : null;
    this.log("status", { status, error: this.error ?? undefined });
    this.broadcastState();
  }

  private async loadVoiceReference(voice: string): Promise<{ mediaType: string; dataBase64: string } | undefined> {
    const name = voice.trim() || "default";
    if (name === "default") return undefined;
    const safe = name.replace(/[^a-zA-Z0-9_-]/g, "");
    const file = path.join(this.server.dataDir, "voices", `${safe}.wav`);
    try {
      const bytes = await fs.readFile(file);
      return { mediaType: "audio/wav", dataBase64: bytes.toString("base64") };
    } catch {
      throw new Error(`voice '${name}' not found in plugin data voices/${safe}.wav`);
    }
  }

  private async executeTool(name: string, args: Record<string, unknown>): Promise<string> {
    const startedAt = Date.now();
    try {
      const result = await this.tools.execute(name, args);
      this.log("tool", { name, durationMs: Date.now() - startedAt, ok: true });
      return result;
    } catch (error) {
      this.log("tool", {
        name,
        durationMs: Date.now() - startedAt,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
  }

  private async handleWatcherFired(watcher: {
    id: string;
    targetId: string;
    targetName: string;
    condition: string;
    note: string;
  }): Promise<void> {
    const body = watcher.note
      ? `${watcher.targetName} (${watcher.targetId}) triggered ${watcher.condition}: ${watcher.note}`
      : `${watcher.targetName} (${watcher.targetId}) triggered ${watcher.condition}.`;
    const title = `Paseo: ${watcher.targetName}`;
    const event = await this.store.addPendingEvent({
      watcherId: watcher.id,
      agentId: watcher.targetId,
      agentName: watcher.targetName,
      title,
      body,
    });
    this.emitJson({ type: "event", event });
    this.emitWatchers();
    this.broadcastState();
    // Text injection into a live MiniCPM session does not make it speak, so always send the
    // Paseo notification and keep the event pending for the next session's instructions.
    try {
      await this.server.notifications.send({
        title,
        body,
        key: event.id,
        open: { type: "screen", screenId: "voice", params: { eventId: event.id } },
        data: { eventId: event.id },
      });
    } catch (error) {
      console.error("[paseo-duplex-voice] notification failed", error);
    }
  }

  private async pump(): Promise<void> {
    if (this.pumping) return;
    this.pumping = true;
    try {
      while (this.unitQueue.length > 0 && this.session) {
        const session = this.session;
        const unit = this.unitQueue.shift()!;
        try {
          const startedAt = Date.now();
          await session.sendUnit(unit);
          const durationMs = Date.now() - startedAt;
          if (durationMs > 1_500) {
            this.log("slow_unit", { durationMs, unitsSent: session.unitsSent });
          }
          if (this.session === session) this.broadcastState();
        } catch (error) {
          if (this.session !== session) break;
          const message = error instanceof Error ? error.message : String(error);
          this.session = null;
          await session.close().catch(() => undefined);
          this.setStatus("error", message);
          break;
        }
      }
    } finally {
      this.pumping = false;
    }
  }

  async start(input: { voice?: string; style?: "concise" | "detailed" }): Promise<VoiceState> {
    await this.stop();
    await this.refreshVoices();
    const prefs = this.store.preferences();
    const voice = input.voice?.trim() || prefs.voice;
    const style = input.style ?? prefs.style;
    await this.store.setPreferences({ voice, style });
    let voiceReference;
    try {
      voiceReference = await this.loadVoiceReference(voice);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.setStatus("error", message);
      throw error;
    }
    const prompt = buildPostAudioInstructions(
      style,
      this.store.memory(),
      this.store.watchers(),
      this.store.pending(),
      this.tools.functionDefinitions(),
    );
    const session = new MiniCPMSession(
      this.effectiveEndpoint(),
      prompt,
      {
        onStatus: (status, error) => {
          if (this.session !== session) return;
          this.setStatus(status, error ?? null);
        },
        onTranscript: (delta) => this.emitJson({ type: "transcript", delta }),
        onAudio: (pcm) => this.emit(pcm as unknown as VoiceEvent),
        onToolCall: (callId, name, args) =>
          this.emitJson({ type: "tool_call", callId, name, arguments: args }),
        onToolResult: (callId, name, output) =>
          this.emitJson({ type: "tool_result", callId, name, output }),
      },
      (name, args) => this.executeTool(name, args),
      voiceReference,
      this.tools.sessionTools(),
    );
    this.session = session;
    this.status = "connecting";
    this.error = null;
    this.broadcastState();
    const connectedAt = Date.now();
    this.log("connect_start", { endpoint: this.effectiveEndpoint() });
    try {
      await session.connect();
      this.log("connect_ok", {
        endpoint: this.effectiveEndpoint(),
        durationMs: Date.now() - connectedAt,
      });
      if (this.session === session) this.setStatus("listening");
    } catch (error) {
      if (this.session === session) this.session = null;
      await session.close().catch(() => undefined);
      const message = error instanceof Error ? error.message : String(error);
      this.log("connect_error", {
        endpoint: this.effectiveEndpoint(),
        durationMs: Date.now() - connectedAt,
        error: message,
      });
      this.setStatus("error", message);
      throw error;
    }
    return this.getState();
  }

  async stop(): Promise<VoiceState> {
    this.unitQueue.length = 0;
    const session = this.session;
    this.session = null;
    if (session) {
      await session.close().catch(() => undefined);
    }
    this.status = "stopped";
    this.error = null;
    this.broadcastState();
    return this.getState();
  }

  ackCommand(input: { commandId: string; ok: boolean; error?: string }): { accepted: boolean } {
    return this.navigation.ack(input);
  }

  pushUnit(sessionId: string, pcm: Uint8Array): { accepted: boolean; reason?: string } {
    const session = this.session;
    if (!session || session.sessionId !== sessionId) {
      return { accepted: false, reason: "no active voice session" };
    }
    if (this.status === "stopped" || this.status === "error") {
      return { accepted: false, reason: "voice session is not ready" };
    }
    if (pcm.byteLength === 0) return { accepted: false, reason: "empty audio unit" };
    if (this.unitQueue.length >= 2) {
      this.unitQueue.shift();
      this.log("unit_dropped", { queueDepth: this.unitQueue.length });
    }
    this.unitQueue.push(new Uint8Array(pcm));
    void this.pump();
    return { accepted: true };
  }
}
