import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfirmationManager } from "./confirmations";

afterEach(() => {
  vi.useRealTimers();
});

describe("ConfirmationManager", () => {
  it("runs a pending action only with an affirmative confirmation", async () => {
    const manager = new ConfirmationManager();
    let ran = false;
    const pending = manager.request({
      summary: "Archive session alpha",
      run: async () => {
        ran = true;
        return "archived";
      },
    });

    expect(ran).toBe(false);
    await expect(manager.confirm(pending.id, "no")).rejects.toThrow(/say yes/);
    expect(ran).toBe(false);
    await expect(manager.confirm(pending.id, "Yes")).resolves.toBe("archived");
    expect(ran).toBe(true);
    await expect(manager.confirm(pending.id, "yes")).rejects.toThrow(/unknown or expired/);
  });

  it("expires pending actions and clears them on cancel", async () => {
    vi.useFakeTimers();
    const manager = new ConfirmationManager(1_000);
    const expired = manager.request({ summary: "Kill terminal", run: async () => "done" });
    vi.advanceTimersByTime(1_500);
    await expect(manager.confirm(expired.id, "yes")).rejects.toThrow(/unknown or expired/);

    const cancelled = manager.request({ summary: "Delete schedule", run: async () => "done" });
    expect(manager.cancel(cancelled.id)).toBe(true);
    expect(manager.cancel(cancelled.id)).toBe(false);
    expect(manager.list()).toEqual([]);
  });
});
