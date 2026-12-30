import { afterEach, describe, expect, it, vi } from "vitest";
import { NavigationBridge } from "./navigation-bridge";

afterEach(() => {
  vi.useRealTimers();
});

describe("NavigationBridge", () => {
  it("emits a command and resolves after the client acknowledges it", async () => {
    const emitted: Array<{ commandId: string; command: unknown }> = [];
    const bridge = new NavigationBridge(
      (commandId, command) => emitted.push({ commandId, command }),
      () => true,
    );
    const pending = bridge.send({ type: "openAgent", agentId: "agent-1", workspaceId: "ws-1" });
    await Promise.resolve();
    expect(emitted).toHaveLength(1);
    expect(emitted[0]?.command).toEqual({
      type: "openAgent",
      agentId: "agent-1",
      workspaceId: "ws-1",
    });
    expect(bridge.ack({ commandId: emitted[0]!.commandId, ok: true })).toEqual({ accepted: true });
    await expect(pending).resolves.toBeUndefined();
    expect(bridge.ack({ commandId: emitted[0]!.commandId, ok: true })).toEqual({ accepted: false });
  });

  it("fails when no client is connected, the client reports an error, or the ack times out", async () => {
    const disconnected = new NavigationBridge(() => {}, () => false);
    await expect(disconnected.send({ type: "openScreen", screenId: "voice" })).rejects.toThrow(
      /No connected Paseo client/,
    );

    let commandId = "";
    const failed = new NavigationBridge(
      (id) => {
        commandId = id;
      },
      () => true,
    );
    const pendingFailure = failed.send({ type: "openWorkspace", workspaceId: "missing" });
    await Promise.resolve();
    failed.ack({ commandId, ok: false, error: "workspace not found" });
    await expect(pendingFailure).rejects.toThrow("workspace not found");

    vi.useFakeTimers();
    const timedOut = new NavigationBridge(
      () => {},
      () => true,
      1_000,
    );
    const pendingTimeout = timedOut.send({ type: "openScreen", screenId: "voice" });
    const assertion = expect(pendingTimeout).rejects.toThrow(/did not acknowledge/);
    await vi.advanceTimersByTimeAsync(1_100);
    await assertion;
  });
});
