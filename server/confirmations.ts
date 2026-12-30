import { randomUUID } from "node:crypto";

export interface PendingConfirmation {
  id: string;
  summary: string;
  expiresAt: number;
}

interface PendingEntry {
  summary: string;
  expiresAt: number;
  run: () => Promise<string>;
}

export interface ConfirmationRequest {
  summary: string;
  run: () => Promise<string>;
  ttlMs?: number;
}

const AFFIRMATIVE = /^(yes|confirm|confirmed|do it|go ahead)$/i;

export class ConfirmationManager {
  private readonly pending = new Map<string, PendingEntry>();

  constructor(private readonly defaultTtlMs = 60_000) {}

  request(input: ConfirmationRequest): PendingConfirmation {
    this.prune();
    const id = `act_${randomUUID().slice(0, 8)}`;
    const expiresAt = Date.now() + Math.max(1_000, input.ttlMs ?? this.defaultTtlMs);
    this.pending.set(id, {
      summary: input.summary,
      expiresAt,
      run: input.run,
    });
    return { id, summary: input.summary, expiresAt };
  }

  async confirm(id: string, confirmation: string): Promise<string> {
    this.prune();
    const entry = this.pending.get(id);
    if (!entry) throw new Error(`confirmation ${id} is unknown or expired`);
    if (!AFFIRMATIVE.test(confirmation.trim())) {
      throw new Error("say yes to confirm the pending action");
    }
    this.pending.delete(id);
    return await entry.run();
  }

  cancel(id: string): boolean {
    this.prune();
    return this.pending.delete(id);
  }

  list(): PendingConfirmation[] {
    this.prune();
    return [...this.pending.entries()].map(([id, entry]) => ({
      id,
      summary: entry.summary,
      expiresAt: entry.expiresAt,
    }));
  }

  clear(): void {
    this.pending.clear();
  }

  private prune(): void {
    const now = Date.now();
    for (const [id, entry] of this.pending) {
      if (entry.expiresAt <= now) this.pending.delete(id);
    }
  }
}
