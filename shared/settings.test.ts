import { describe, expect, it } from "vitest";
import { duplexSettings } from "./settings";

describe("duplexSettings", () => {
  it("accepts an empty default endpoint and ws/wss URLs", () => {
    expect(duplexSettings.schema.parse({})).toEqual({ endpoint: "" });
    expect(duplexSettings.schema.parse({ endpoint: " ws://127.0.0.1:9000/v1/realtime " })).toEqual({
      endpoint: "ws://127.0.0.1:9000/v1/realtime",
    });
    expect(
      duplexSettings.schema.parse({ endpoint: "wss://voice.example.com/v1/realtime" }),
    ).toEqual({ endpoint: "wss://voice.example.com/v1/realtime" });
  });

  it("rejects non-WebSocket URLs", () => {
    expect(duplexSettings.schema.safeParse({ endpoint: "https://voice.example.com" }).success).toBe(
      false,
    );
    expect(duplexSettings.schema.safeParse({ endpoint: "not a url" }).success).toBe(false);
  });
});
