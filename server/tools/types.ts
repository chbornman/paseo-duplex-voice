import type { MemoryEntry, Watcher } from "../../shared/voice";
import type { ConfirmationManager } from "../confirmations";
import type { NavigationBridge } from "../navigation-bridge";
import type { PaseoApi, WatchCondition } from "../paseo-tools";

export interface ToolRuntime {
  readonly paseo: PaseoApi;
  readonly confirmations: ConfirmationManager;
  readonly navigation: NavigationBridge;
  remember(text: string, tags?: string[]): Promise<MemoryEntry>;
  forget(id: string): Promise<boolean>;
  createWatch(target: string, condition: WatchCondition, note: string): Promise<Watcher>;
  cancelWatch(id: string): Promise<boolean>;
  memory(): MemoryEntry[];
  broadcastState(): void;
}

export interface DuplexTool {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  execute(args: Record<string, unknown>): Promise<string>;
}

export function stringArg(args: Record<string, unknown>, name: string): string {
  const value = args[name];
  return typeof value === "string" ? value : "";
}

export function numberArg(
  args: Record<string, unknown>,
  name: string,
  fallback: number,
): number {
  const value = args[name];
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

export function sessionToolDefinition(tool: DuplexTool) {
  return {
    type: "function" as const,
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
  };
}

export function functionToolDefinition(tool: DuplexTool) {
  return {
    type: "function" as const,
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
    },
  };
}
