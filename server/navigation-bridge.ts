import { randomUUID } from "node:crypto";
import type { NavigationCommand } from "../shared/voice";

interface PendingNavigation {
  resolve: () => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export class NavigationBridge {
  private readonly pending = new Map<string, PendingNavigation>();

  constructor(
    private readonly emitCommand: (commandId: string, command: NavigationCommand) => void,
    private readonly hasClient: () => boolean,
    private readonly timeoutMs = 8_000,
  ) {}

  send(command: NavigationCommand): Promise<void> {
    if (!this.hasClient()) {
      return Promise.reject(new Error("No connected Paseo client for navigation"));
    }
    const commandId = `cmd_${randomUUID().slice(0, 8)}`;
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(commandId);
        reject(new Error("Paseo client did not acknowledge navigation"));
      }, this.timeoutMs);
      timer.unref?.();
      this.pending.set(commandId, { resolve, reject, timer });
      try {
        this.emitCommand(commandId, command);
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(commandId);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  ack(input: { commandId: string; ok: boolean; error?: string }): { accepted: boolean } {
    const entry = this.pending.get(input.commandId);
    if (!entry) return { accepted: false };
    clearTimeout(entry.timer);
    this.pending.delete(input.commandId);
    if (input.ok) entry.resolve();
    else entry.reject(new Error(input.error?.trim() || "Navigation failed"));
    return { accepted: true };
  }

  dispose(): void {
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(new Error("Plugin stopped"));
    }
    this.pending.clear();
  }
}
