import {
  functionToolDefinition,
  sessionToolDefinition,
  type DuplexTool,
} from "./types";

export class ToolRegistry {
  private readonly tools = new Map<string, DuplexTool>();

  register(tools: readonly DuplexTool[]): void {
    for (const tool of tools) {
      if (!/^[a-z][a-z0-9_]*$/.test(tool.name)) {
        throw new Error(`invalid tool name '${tool.name}'`);
      }
      if (this.tools.has(tool.name)) {
        throw new Error(`duplicate tool '${tool.name}'`);
      }
      this.tools.set(tool.name, tool);
    }
  }

  all(): DuplexTool[] {
    return [...this.tools.values()];
  }

  sessionTools() {
    return this.all().map(sessionToolDefinition);
  }

  functionDefinitions() {
    return this.all().map(functionToolDefinition);
  }

  async execute(name: string, args: Record<string, unknown>): Promise<string> {
    const tool = this.tools.get(name);
    if (!tool) throw new Error(`unknown tool '${name}'`);
    return await tool.execute(args);
  }
}
