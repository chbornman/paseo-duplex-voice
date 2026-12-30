import type { Watcher, WatcherCondition } from "../shared/voice";
import { resolveAgent, type PaseoApi } from "./paseo-tools";
import type { VoiceStore } from "./store";

interface ArmedWatcher {
  stop: () => void;
}

export class WatcherManager {
  private readonly armed = new Map<string, ArmedWatcher>();

  constructor(
    private readonly store: VoiceStore,
    private readonly paseo: PaseoApi,
    private readonly onFire: (watcher: Watcher) => Promise<void>,
  ) {}

  async restore(): Promise<void> {
    for (const watcher of this.store.watchers()) {
      await this.arm(watcher);
    }
  }

  async create(
    target: string,
    condition: WatcherCondition,
    note: string,
  ): Promise<Watcher> {
    const { agent } = await resolveAgent(this.paseo, target);
    const title = String(agent.title ?? "(untitled)").split(/\s+/).join(" ");
    const watcher = await this.store.addWatcher({
      targetId: agent.id,
      targetName: title || agent.id.slice(0, 7),
      condition,
      note: note || "",
    });
    await this.arm(watcher);
    return watcher;
  }

  async cancel(id: string): Promise<boolean> {
    this.disarm(id);
    return this.store.removeWatcher(id);
  }

  async cleanup(): Promise<void> {
    for (const id of [...this.armed.keys()]) this.disarm(id);
  }

  private disarm(id: string): void {
    const entry = this.armed.get(id);
    if (!entry) return;
    this.armed.delete(id);
    try {
      entry.stop();
    } catch (error) {
      console.error("[paseo-duplex-voice] watcher stop failed", error);
    }
  }

  private async arm(watcher: Watcher): Promise<void> {
    if (this.armed.has(watcher.id)) return;
    const handle = this.paseo.agents.ref(watcher.targetId);
    let fired = false;
    let subscription: ReturnType<typeof handle.timeline.subscribe> | null = null;

    const fire = (): void => {
      if (fired) return;
      fired = true;
      this.disarm(watcher.id);
      void this.store
        .removeWatcher(watcher.id)
        .catch((error) => console.error("[paseo-duplex-voice] watcher remove failed", error));
      void this.onFire(watcher).catch((error) =>
        console.error("[paseo-duplex-voice] watcher handler failed", error),
      );
    };

    const matches = (update: unknown): boolean => {
      if (!update || typeof update !== "object") return false;
      const event = (update as { event?: { type?: string; item?: { type?: string } } }).event;
      if (!event || typeof event.type !== "string") return false;
      if (watcher.condition === "assistant_message") {
        return event.type === "timeline" && event.item?.type === "assistant_message";
      }
      if (watcher.condition === "turn_completed") {
        return event.type === "turn_completed";
      }
      return (
        event.type === "turn_completed" ||
        event.type === "turn_failed" ||
        event.type === "turn_canceled"
      );
    };

    try {
      subscription = handle.timeline.subscribe((update) => {
        if (matches(update)) fire();
      });
      await subscription.ready;
    } catch (error) {
      console.error("[paseo-duplex-voice] watcher subscribe failed", error);
      try {
        subscription?.();
      } catch {
        // ignore
      }
      return;
    }

    if (fired) {
      try {
        subscription();
      } catch {
        // ignore
      }
      return;
    }
    this.armed.set(watcher.id, {
      stop: () => {
        subscription?.();
      },
    });
  }
}
