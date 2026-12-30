import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";
import { DEFAULT_ENDPOINT } from "./voice";

function isWebSocketEndpoint(value: string): boolean {
  if (value.length > 500) return false;
  try {
    const url = new URL(value);
    return (url.protocol === "ws:" || url.protocol === "wss:") && url.hostname.length > 0;
  } catch {
    return false;
  }
}

export const duplexSettings = defineSettings({
  id: "duplex",
  scope: "host",
  version: 1,
  schema: z.object({
    /**
     * Empty uses the daemon environment or the built-in local default.
     * Set a ws:// or wss:// URL to send voice sessions to another MiniCPM server.
     */
    endpoint: z
      .string()
      .trim()
      .max(500)
      .refine((value) => value === "" || isWebSocketEndpoint(value), {
        message: "Use a ws:// or wss:// URL, or leave blank for the default",
      })
      .default(""),
  }),
});

export type DuplexSettings = z.infer<typeof duplexSettings.schema>;

export { DEFAULT_ENDPOINT };
