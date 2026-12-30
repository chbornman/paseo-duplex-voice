import type { PluginClientContext } from "@getpaseo/plugin/client";
import type {
  MemoryEntry,
  NavigationCommand,
  PendingEvent,
  VoiceEvent,
  VoiceJsonEvent,
  VoiceState,
  Watcher,
} from "../shared/voice";
import {
  voiceAudioPushRpc,
  voiceCommandResultRpc,
  voiceEventsSubscription,
  voicePendingAckRpc,
  voiceSessionStartRpc,
  voiceSessionStopRpc,
  voiceSnapshotRpc,
} from "../shared/voice";

interface PluginAudioSessionLike {
  readonly sampleRate: number;
  startCapture(): Promise<void>;
  stopCapture(options?: { discard?: boolean }): Promise<void>;
  onCaptureData(listener: (pcm: Uint8Array) => void): () => void;
  onVolume(listener: (level: number) => void): () => void;
  onInterruption(listener: (reason: string) => void): () => void;
  playPcm(data: Uint8Array, options: { sampleRate: number }): Promise<void>;
  clearPlayback(): void;
  close(): Promise<void>;
}

interface PluginAudioHostLike {
  open(options?: { captureMode?: "conversation" | "dictation" }): Promise<PluginAudioSessionLike>;
}

interface PluginNavigationLike {
  openAgent(input: { agentId: string; serverId?: string; focusHost?: boolean }): void;
  openWorkspace(input: { workspaceId: string; serverId?: string; focusHost?: boolean }): void;
}

export interface DuplexSnapshot {
  state: VoiceState;
  memory: MemoryEntry[];
  watchers: Watcher[];
  pending: PendingEvent[];
  transcript: string;
  toolLog: string[];
  volume: number;
  busy: boolean;
  error: string | null;
  voice: string;
  muted: boolean;
  style: "concise" | "detailed";
  subscriptionStatus: string;
}

const EMPTY_STATE: VoiceState = {
  status: "stopped",
  sessionId: null,
  error: null,
  voice: "default",
  voices: ["default"],
  style: "concise",
  endpoint: "",
  endpointDefault: "ws://127.0.0.1:8000/v1/realtime",
  unitsSent: 0,
  pendingEvents: 0,
  memoryCount: 0,
  watcherCount: 0,
};

const UNIT_BYTES = 32000;
const OUTPUT_SAMPLE_RATE = 24000;
const BASE64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

export function bytesToBase64(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i]!;
    const b1 = i + 1 < bytes.length ? bytes[i + 1]! : 0;
    const b2 = i + 2 < bytes.length ? bytes[i + 2]! : 0;
    out += BASE64_ALPHABET[b0 >> 2];
    out += BASE64_ALPHABET[((b0 & 0x03) << 4) | (b1 >> 4)];
    out += i + 1 < bytes.length ? BASE64_ALPHABET[((b1 & 0x0f) << 2) | (b2 >> 6)] : "=";
    out += i + 2 < bytes.length ? BASE64_ALPHABET[b2 & 0x3f] : "=";
  }
  return out;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class DuplexVoiceController {
  private readonly listeners = new Set<() => void>();
  private readonly endedListeners = new Set<() => void>();
  private wasActive = false;
  private readonly audioHost: PluginAudioHostLike | null;
  private snapshot: DuplexSnapshot = {
    state: EMPTY_STATE,
    memory: [],
    watchers: [],
    pending: [],
    transcript: "",
    toolLog: [],
    volume: 0,
    busy: false,
    error: null,
    voice: EMPTY_STATE.voice,
    muted: false,
    style: EMPTY_STATE.style,
    subscriptionStatus: "idle",
  };
  private audio: PluginAudioSessionLike | null = null;
  private sessionId: string | null = null;
  private unitBuffer = new Uint8Array(UNIT_BYTES);
  private unitOffset = 0;
  private lastVolumeAt = 0;
  private lastVolume = -1;
  private initPromise: Promise<void> | null = null;
  private unsubscribe: (() => void) | null = null;
  private navigation: PluginNavigationLike | null = null;
  private disposed = false;

  constructor(private readonly client: PluginClientContext) {
    const host = (client as unknown as { audio?: PluginAudioHostLike }).audio;
    this.audioHost = host && typeof host.open === "function" ? host : null;
  }

  getSnapshot = (): DuplexSnapshot => this.snapshot;

  private emit(patch: Partial<DuplexSnapshot>): void {
    if (this.disposed) return;
    this.snapshot = { ...this.snapshot, ...patch };
    for (const listener of [...this.listeners]) {
      try {
        listener();
      } catch {
        // A screen listener must not break the voice session.
      }
    }
    const status = this.snapshot.state.status;
    const active = status === "connecting" || status === "listening" || status === "speaking";
    if (active !== this.wasActive) {
      this.wasActive = active;
      if (!active) {
        for (const listener of [...this.endedListeners]) {
          try {
            listener();
          } catch {
            // ignore listener errors
          }
        }
      }
    }
  }

  onEnded(listener: () => void): () => void {
    this.endedListeners.add(listener);
    if (!this.wasActive) {
      queueMicrotask(() => {
        if (!this.wasActive && this.endedListeners.has(listener)) listener();
      });
    }
    return () => {
      this.endedListeners.delete(listener);
    };
  }

  private patchState(patch: Partial<DuplexSnapshot>): void {
    this.emit(patch);
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  get hasAudioHost(): boolean {
    return this.audioHost !== null;
  }

  private startSubscription(): void {
    if (this.unsubscribe || this.disposed) return;
    this.patchState({ subscriptionStatus: "connecting" });
    try {
      const handle = this.client.subscribe(
        voiceEventsSubscription,
        {},
        (event) => this.handleEvent(event),
        {
          onClosed: ({ error }) => {
            if (this.disposed) return;
            this.patchState({
              subscriptionStatus: error ? `error: ${error.message}` : "closed",
            });
          },
        },
      );
      this.unsubscribe = () => {
        try {
          handle();
        } catch {
          // ignore
        }
      };
      void handle.ready
        .then(() => {
          if (!this.disposed) this.patchState({ subscriptionStatus: "live" });
        })
        .catch((error: unknown) => {
          if (!this.disposed) {
            this.patchState({ subscriptionStatus: `error: ${messageOf(error)}` });
          }
        });
    } catch (error) {
      this.patchState({ subscriptionStatus: `error: ${messageOf(error)}` });
    }
  }

  init(): Promise<void> {
    if (!this.initPromise) {
      this.initPromise = (async () => {
        this.startSubscription();
        try {
          const snapshot = await this.client.rpc(voiceSnapshotRpc, {});
          this.patchState({
            state: snapshot.state,
            memory: snapshot.memory,
            watchers: snapshot.watchers,
            pending: snapshot.pending,
            voice: snapshot.state.voice,
            style: snapshot.state.style,
          });
        } catch (error) {
          this.patchState({ error: messageOf(error) });
        }
      })();
    }
    return this.initPromise;
  }

  private handleEvent(event: VoiceEvent): void {
    if (event instanceof Uint8Array) {
      const audio = this.audio;
      if (!audio) return;
      void audio.playPcm(event, { sampleRate: OUTPUT_SAMPLE_RATE }).catch((error: unknown) => {
        const message = messageOf(error);
        if (message !== "Playback stopped" && !this.disposed) {
          console.error("[paseo-duplex-voice] PCM playback failed", error);
        }
      });
      return;
    }
    this.handleJsonEvent(event);
  }

  attachNavigation(navigation: PluginNavigationLike | null): void {
    this.navigation = navigation;
  }

  private handleJsonEvent(event: VoiceJsonEvent): void {
    switch (event.type) {
      case "state":
        this.patchState({
          state: event.state,
          voice: event.state.voice || this.snapshot.voice,
          style: event.state.style || this.snapshot.style,
        });
        break;
      case "transcript":
        this.patchState({
          transcript: (this.snapshot.transcript + event.delta).slice(-4000),
        });
        break;
      case "tool_call":
        this.patchState({
          toolLog: [...this.snapshot.toolLog, `call ${event.name} ${event.arguments}`].slice(-8),
        });
        break;
      case "tool_result":
        this.patchState({
          toolLog: [...this.snapshot.toolLog, `result ${event.name}: ${event.output}`].slice(-8),
        });
        break;
      case "memory":
        this.patchState({ memory: event.items });
        break;
      case "watchers":
        this.patchState({ watchers: event.items });
        break;
      case "event":
        this.patchState({
          pending: this.snapshot.pending.some((item) => item.id === event.event.id)
            ? this.snapshot.pending
            : [...this.snapshot.pending, event.event],
        });
        break;
      case "event_removed":
        this.patchState({
          pending: this.snapshot.pending.filter((item) => item.id !== event.id),
        });
        break;
      case "command":
        void this.runNavigationCommand(event.commandId, event.command);
        break;
      case "error":
        this.patchState({ error: event.message });
        break;
    }
  }

  private async runNavigationCommand(
    commandId: string,
    command: NavigationCommand,
  ): Promise<void> {
    let error: string | null = null;
    try {
      await this.executeNavigationCommand(command);
    } catch (cause) {
      error = messageOf(cause);
    }
    try {
      await this.client.rpc(voiceCommandResultRpc, {
        commandId,
        ok: error === null,
        ...(error ? { error: error.slice(0, 500) } : {}),
      });
    } catch {
      // The server bridge times out if the acknowledgement cannot be delivered.
    }
  }

  private async executeNavigationCommand(command: NavigationCommand): Promise<void> {
    const navigation = this.navigation;
    switch (command.type) {
      case "openAgent": {
        if (navigation) {
          navigation.openAgent({
            agentId: command.agentId,
            ...(command.serverId ? { serverId: command.serverId } : {}),
            focusHost: true,
          });
          return;
        }
        if (command.workspaceId) {
          this.client
            .workspaceLayout(command.workspaceId)
            .open(
              { panelId: "paseo/agent", params: { agentId: command.agentId } },
              { intent: "reveal" },
            );
          return;
        }
        throw new Error("Navigation is unavailable on this Paseo client");
      }
      case "openWorkspace": {
        if (!navigation) throw new Error("Navigation is unavailable on this Paseo client");
        navigation.openWorkspace({
          workspaceId: command.workspaceId,
          ...(command.serverId ? { serverId: command.serverId } : {}),
          focusHost: true,
        });
        return;
      }
      case "openTerminal": {
        if (navigation) {
          navigation.openWorkspace({
            workspaceId: command.workspaceId,
            ...(command.serverId ? { serverId: command.serverId } : {}),
            focusHost: true,
          });
        }
        this.client
          .workspaceLayout(command.workspaceId)
          .open(
            { panelId: "paseo/terminal", params: { terminalId: command.terminalId } },
            { intent: "reveal" },
          );
        return;
      }
      case "openPanel": {
        if (navigation) {
          navigation.openWorkspace({
            workspaceId: command.workspaceId,
            ...(command.serverId ? { serverId: command.serverId } : {}),
            focusHost: true,
          });
        }
        this.client.workspaceLayout(command.workspaceId).open(
          { panelId: command.panelId, params: command.params },
          { intent: "reveal" },
        );
        return;
      }
      case "openScreen":
        this.client.openScreen({
          screenId: command.screenId,
          ...(command.params ? { params: command.params } : {}),
        });
        return;
      case "openSettings":
        this.client.openSettings(command.screenId);
        return;
    }
  }

  private handleCapture(pcm: Uint8Array): void {
    if (!this.audio || !this.sessionId) return;
    let offset = 0;
    while (offset < pcm.byteLength) {
      const take = Math.min(UNIT_BYTES - this.unitOffset, pcm.byteLength - offset);
      if (this.snapshot.muted) {
        this.unitBuffer.fill(0, this.unitOffset, this.unitOffset + take);
      } else {
        this.unitBuffer.set(pcm.subarray(offset, offset + take), this.unitOffset);
      }
      this.unitOffset += take;
      offset += take;
      if (this.unitOffset === UNIT_BYTES) {
        const payload = this.unitBuffer;
        this.unitBuffer = new Uint8Array(UNIT_BYTES);
        this.unitOffset = 0;
        const sessionId = this.sessionId;
        if (!sessionId) continue;
        void this.client
          .rpc(voiceAudioPushRpc, { sessionId, pcmBase64: bytesToBase64(payload) })
          .then((result) => {
            if (!result.accepted && result.reason) {
              this.patchState({ error: `Audio not accepted: ${result.reason}` });
            }
          })
          .catch((error: unknown) => {
            this.patchState({ error: messageOf(error) });
          });
      }
    }
  }

  async start(): Promise<void> {
    if (this.disposed) throw new Error("Plugin has stopped");
    if (!this.audioHost) {
      throw new Error(
        "This Paseo build does not expose the plugin audio API. Use a build with plugin audio support.",
      );
    }
    if (this.snapshot.busy) return;
    if (this.audio) return;
    await this.init();
    const audioHost = this.audioHost;
    this.unitBuffer = new Uint8Array(UNIT_BYTES);
    this.unitOffset = 0;
    this.lastVolumeAt = 0;
    this.lastVolume = -1;
    this.patchState({
      busy: true,
      error: null,
      transcript: "",
      toolLog: [],
      volume: 0,
      muted: false,
    });
    try {
      const audio = await audioHost.open({ captureMode: "conversation" });
      this.audio = audio;
      audio.onCaptureData((pcm) => this.handleCapture(pcm));
      audio.onVolume((level) => {
        const now = Date.now();
        if (now - this.lastVolumeAt < 80 && Math.abs(level - this.lastVolume) < 0.08) return;
        this.lastVolumeAt = now;
        this.lastVolume = level;
        this.patchState({ volume: this.snapshot.muted ? 0 : level });
      });
      audio.onInterruption((reason) => {
        this.patchState({ error: `Audio interrupted: ${reason}` });
        void this.stop();
      });
      const started = await this.client.rpc(voiceSessionStartRpc, {
        voice: this.snapshot.voice,
        style: this.snapshot.style,
      });
      this.sessionId = started.sessionId;
      this.patchState({ state: started });
      await audio.startCapture();
    } catch (error) {
      await this.stopAudio();
      this.sessionId = null;
      this.patchState({ error: messageOf(error), busy: false });
      throw error;
    } finally {
      this.patchState({ busy: false });
    }
  }

  private async stopAudio(): Promise<void> {
    const audio = this.audio;
    this.audio = null;
    this.unitOffset = 0;
    this.unitBuffer = new Uint8Array(UNIT_BYTES);
    if (!audio) return;
    try {
      await audio.stopCapture({ discard: true });
    } catch {
      // Capture may already be stopped.
    }
    try {
      audio.clearPlayback();
    } catch {
      // ignore
    }
    await audio.close().catch(() => undefined);
  }

  async stop(): Promise<void> {
    this.sessionId = null;
    await this.stopAudio();
    try {
      const stopped = await this.client.rpc(voiceSessionStopRpc, {});
      this.patchState({ state: stopped, volume: 0, muted: false });
    } catch {
      this.patchState({
        state: { ...this.snapshot.state, status: "stopped", sessionId: null },
        volume: 0,
        muted: false,
      });
    }
  }

  async toggle(): Promise<boolean> {
    const active =
      this.snapshot.state.status === "listening" ||
      this.snapshot.state.status === "speaking" ||
      this.snapshot.state.status === "connecting" ||
      this.audio !== null;
    if (active) {
      await this.stop();
      return false;
    }
    await this.start();
    return true;
  }

  setVoice(voice: string): void {
    this.patchState({ voice });
  }


  setMuted(muted: boolean): void {
    if (muted) this.unitBuffer.fill(0);
    this.patchState({ muted, volume: muted ? 0 : this.snapshot.volume });
  }

  toggleMuted(): void {
    this.setMuted(!this.snapshot.muted);
  }

  setStyle(style: "concise" | "detailed"): void {
    this.patchState({ style });
  }

  async dismissPending(id: string): Promise<void> {
    try {
      await this.client.rpc(voicePendingAckRpc, { id });
      this.patchState({
        pending: this.snapshot.pending.filter((item) => item.id !== id),
      });
    } catch (error) {
      this.patchState({ error: messageOf(error) });
    }
  }

  dispose(): void {
    this.disposed = true;
    this.unsubscribe?.();
    this.unsubscribe = null;
    if (this.sessionId) {
      void this.client.rpc(voiceSessionStopRpc, {}).catch(() => undefined);
    }
    this.sessionId = null;
    this.audio?.close().catch(() => undefined);
    this.audio = null;
    this.listeners.clear();
    this.endedListeners.clear();
  }
}
