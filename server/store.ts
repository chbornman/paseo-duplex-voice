import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { z } from "zod";
import {
  memoryEntrySchema,
  pendingEventSchema,
  voiceStyleSchema,
  watcherSchema,
  type MemoryEntry,
  type PendingEvent,
  type VoiceState,
  type Watcher,
  type WatcherCondition,
} from "../shared/voice";

const MAX_MEMORY_ENTRIES = 100;
const MAX_PENDING_EVENTS = 100;

const preferencesSchema = z.object({
  voice: z.string().default("default"),
  style: voiceStyleSchema.default("concise"),
});

const persistedStateSchema = z.object({
  version: z.literal(1),
  memory: z.array(memoryEntrySchema).default([]),
  watchers: z.array(watcherSchema).default([]),
  pending: z.array(pendingEventSchema).default([]),
  preferences: preferencesSchema.default({ voice: "default", style: "concise" }),
});

type PersistedState = z.infer<typeof persistedStateSchema>;

function freshState(): PersistedState {
  return persistedStateSchema.parse({ version: 1 });
}

export class VoiceStore {
  private state: PersistedState = freshState();
  private readonly file: string;
  private writeChain: Promise<void> = Promise.resolve();

  constructor(dataDir: string) {
    this.file = path.join(dataDir, "state.json");
  }

  async load(): Promise<void> {
    await fs.mkdir(path.dirname(this.file), { recursive: true });
    try {
      const raw = await fs.readFile(this.file, "utf8");
      this.state = persistedStateSchema.parse(JSON.parse(raw));
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT") {
        console.error("[paseo-duplex-voice] state load failed; starting fresh", error);
        try {
          const stamp = new Date().toISOString().replace(/[:.]/g, "-");
          await fs.copyFile(this.file, `${this.file}.corrupt-${stamp}.json`);
        } catch {
          // Ignore backup failures; runtime state still starts fresh.
        }
      }
      this.state = freshState();
    }
  }

  private async writeNow(): Promise<void> {
    const tmp = `${this.file}.${randomUUID()}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(this.state, null, 2), "utf8");
    await fs.rename(tmp, this.file);
  }

  private mutate<T>(fn: (state: PersistedState) => T): Promise<T> {
    const run = this.writeChain.then(async () => {
      const result = fn(this.state);
      await this.writeNow();
      return result;
    });
    this.writeChain = run.then(
      () => undefined,
      (error) => {
        console.error("[paseo-duplex-voice] state write failed", error);
      },
    );
    return run;
  }

  preferences(): PersistedState["preferences"] {
    return { ...this.state.preferences };
  }

  setPreferences(patch: Partial<PersistedState["preferences"]>): Promise<void> {
    return this.mutate((state) => {
      state.preferences = preferencesSchema.parse({ ...state.preferences, ...patch });
    });
  }

  memory(): MemoryEntry[] {
    return this.state.memory.map((entry) => ({ ...entry, tags: [...entry.tags] }));
  }

  remember(text: string, tags: string[] = []): Promise<MemoryEntry> {
    const entry: MemoryEntry = {
      id: `mem_${randomUUID().slice(0, 8)}`,
      text,
      tags,
      createdAt: new Date().toISOString(),
    };
    return this.mutate((state) => {
      state.memory.push(entry);
      if (state.memory.length > MAX_MEMORY_ENTRIES) {
        state.memory.splice(0, state.memory.length - MAX_MEMORY_ENTRIES);
      }
      return { ...entry, tags: [...entry.tags] };
    });
  }

  forget(id: string): Promise<boolean> {
    return this.mutate((state) => {
      const before = state.memory.length;
      state.memory = state.memory.filter((entry) => entry.id !== id);
      return state.memory.length !== before;
    });
  }

  watchers(): Watcher[] {
    return this.state.watchers.map((watcher) => ({ ...watcher }));
  }

  addWatcher(input: {
    targetId: string;
    targetName: string;
    condition: WatcherCondition;
    note: string;
  }): Promise<Watcher> {
    const watcher: Watcher = {
      id: `watch_${randomUUID().slice(0, 8)}`,
      targetId: input.targetId,
      targetName: input.targetName,
      condition: input.condition,
      note: input.note,
      createdAt: new Date().toISOString(),
    };
    return this.mutate((state) => {
      state.watchers.push(watcher);
      return { ...watcher };
    });
  }

  removeWatcher(id: string): Promise<boolean> {
    return this.mutate((state) => {
      const before = state.watchers.length;
      state.watchers = state.watchers.filter((watcher) => watcher.id !== id);
      return state.watchers.length !== before;
    });
  }

  pending(): PendingEvent[] {
    return this.state.pending.map((event) => ({ ...event }));
  }

  addPendingEvent(input: Omit<PendingEvent, "id" | "createdAt" | "deliveredAt">): Promise<PendingEvent> {
    const event: PendingEvent = {
      ...input,
      id: `evt_${randomUUID().slice(0, 8)}`,
      createdAt: new Date().toISOString(),
      deliveredAt: null,
    };
    return this.mutate((state) => {
      state.pending.push(event);
      if (state.pending.length > MAX_PENDING_EVENTS) {
        state.pending.splice(0, state.pending.length - MAX_PENDING_EVENTS);
      }
      return { ...event };
    });
  }

  ackPending(id: string): Promise<boolean> {
    return this.mutate((state) => {
      const before = state.pending.length;
      state.pending = state.pending.filter((event) => event.id !== id);
      return state.pending.length !== before;
    });
  }

  markPendingDelivered(id: string): Promise<void> {
    return this.mutate((state) => {
      const event = state.pending.find((item) => item.id === id);
      if (event && !event.deliveredAt) {
        event.deliveredAt = new Date().toISOString();
      }
    });
  }

  summaryCounts(): { pendingEvents: number; memoryCount: number; watcherCount: number } {
    return {
      pendingEvents: this.state.pending.length,
      memoryCount: this.state.memory.length,
      watcherCount: this.state.watchers.length,
    };
  }
}

export type VoiceRuntimeStatus = VoiceState["status"];
