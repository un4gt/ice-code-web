import { describe, expect, it } from "vite-plus/test";

import * as ClientTracer from "./clientTracer";
import { configureClientTracing, isClientTracingEnabled } from "./clientTracing";

describe("clientTracing", () => {
  it("keeps OTLP export disabled unless otlpTracesEnabled or localTracingEnabled is true", () => {
    expect(isClientTracingEnabled(null)).toBe(false);
    expect(isClientTracingEnabled(undefined)).toBe(false);
    expect(isClientTracingEnabled({ otlpTracesEnabled: false, localTracingEnabled: false })).toBe(
      false,
    );
    expect(isClientTracingEnabled({ otlpTracesEnabled: true, localTracingEnabled: false })).toBe(
      true,
    );
    expect(isClientTracingEnabled({ otlpTracesEnabled: false, localTracingEnabled: true })).toBe(
      true,
    );
  });

  it("does not install a tracer delegate when tracing is disabled", async () => {
    await configureClientTracing(false);
    expect(ClientTracer.hasDelegate()).toBe(false);
  });
});
