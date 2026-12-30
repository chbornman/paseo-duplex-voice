import { describe, expect, it } from "vitest";
import { ConfirmationManager } from "../confirmations";
import { NavigationBridge } from "../navigation-bridge";
import { agentTools } from "./agents";
import { automationTools } from "./automation";
import { coreTools } from "./core";
import { navigationTools } from "./navigation";
import { questionTools } from "./questions";
import { ToolRegistry } from "./registry";
import { terminalTools } from "./terminals";
import type { ToolRuntime } from "./types";

describe("Duplex tool registry", () => {
  it("registers every tool module without duplicate names", () => {
    const runtime: ToolRuntime = {
      paseo: {} as ToolRuntime["paseo"],
      confirmations: new ConfirmationManager(),
      navigation: new NavigationBridge(() => {}, () => true),
      remember: async () => {
        throw new Error("not used");
      },
      forget: async () => false,
      createWatch: async () => {
        throw new Error("not used");
      },
      cancelWatch: async () => false,
      memory: () => [],
      broadcastState: () => {},
    };
    const registry = new ToolRegistry();
    registry.register([
      ...coreTools(runtime),
      ...agentTools(runtime),
      ...questionTools(runtime),
      ...navigationTools(runtime),
      ...automationTools(runtime),
      ...terminalTools(runtime),
    ]);

    const names = registry.all().map((tool) => tool.name);
    expect(new Set(names).size).toBe(names.length);
    expect(names).toHaveLength(62);
    const promptBytes = Buffer.byteLength(JSON.stringify(registry.functionDefinitions()));
    const sessionBytes = Buffer.byteLength(JSON.stringify(registry.sessionTools()));
    expect(promptBytes).toBeLessThan(80_000);
    expect(sessionBytes).toBeLessThan(80_000);
    console.log(JSON.stringify({ tools: names.length, promptBytes, sessionBytes }));
  });
});
