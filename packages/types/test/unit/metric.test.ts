import { describe, expect, it } from "vitest";
import { AgentConfigSchema } from "../../src/config.js";
import { decodeEnvelopeItems, encodeEnvelope } from "../../src/codec.js";
import { EnvelopeItemSchema } from "../../src/envelope.js";
import { HostMetricsSchema, type HostMetrics } from "../../src/metric.js";

const g = (min: number, avg: number, max: number) => ({ min, avg, max });

function sample(overrides: Partial<HostMetrics> = {}): HostMetrics {
  return {
    host: "web-1",
    windowStart: "2026-12-29T10:00:00.000Z",
    windowEnd: "2026-12-29T10:01:00.000Z",
    samples: 4,
    uptimeSeconds: 86_400,
    cpu: {
      cores: 4,
      usagePct: g(5, 20, 97),
      load1: g(0.1, 0.5, 2),
      load5: g(0.3, 0.4, 0.6),
      load15: g(0.2, 0.2, 0.3),
    },
    memory: { totalBytes: 8e9, availableBytes: g(1e9, 2e9, 3e9), swapUsedBytes: g(0, 0, 0) },
    disks: [{ path: "/", totalBytes: 100e9, freeBytes: g(40e9, 40e9, 40e9) }],
    agent: { queuedItems: g(0, 3, 12), spoolBytes: g(0, 0, 0), droppedItems: 0 },
    ...overrides,
  };
}

describe("HostMetricsSchema", () => {
  it("accepts a full summary, and one without swap or disks (a host where they can't be read)", () => {
    expect(HostMetricsSchema.safeParse(sample()).success).toBe(true);
    const bare = sample({ disks: [] });
    delete (bare.memory as { swapUsedBytes?: unknown }).swapUsedBytes;
    expect(HostMetricsSchema.safeParse(bare).success).toBe(true);
  });

  it("rejects what would be stored wrong or served back unbounded", () => {
    const bad: unknown[] = [
      sample({ host: "" }),
      sample({ host: "h".repeat(256) }),
      sample({ samples: 0 }),
      sample({ windowStart: "yesterday" }),
      sample({ cpu: { ...sample().cpu, usagePct: g(-1, 0, 0) } }),
      sample({ cpu: { ...sample().cpu, cores: 0 } }),
      sample({
        disks: Array.from({ length: 17 }, (_, i) => ({
          path: `/d${i}`,
          totalBytes: 1,
          freeBytes: g(1, 1, 1),
        })),
      }),
      sample({ agent: { ...sample().agent, droppedItems: 1.5 } }),
      { ...sample(), memory: { totalBytes: 1 } },
    ];
    for (const b of bad) expect(HostMetricsSchema.safeParse(b).success).toBe(false);
    // NaN and Infinity cannot come from JSON, but a buggy collector must not produce them either.
    expect(HostMetricsSchema.safeParse(sample({ uptimeSeconds: Number.NaN })).success).toBe(false);
  });

  it("travels as a priority-0 `metric` envelope item and decodes unchanged", () => {
    const item = { type: "metric" as const, priority: 0 as const, payload: sample() };
    expect(EnvelopeItemSchema.safeParse(item).success).toBe(true);
    const wire = encodeEnvelope({
      sentAt: new Date().toISOString(),
      sdkVersion: "0.3.0",
      items: [item],
    });
    expect(decodeEnvelopeItems(wire)).toEqual([item]);
  });
});

describe("AgentConfigSchema.metrics", () => {
  const base = { backendUrl: "http://localhost:8080/ingest", apiKey: "k" };

  it("is on by default, for `/`, without any setting (existing configs keep working)", () => {
    const config = AgentConfigSchema.parse(base);
    expect(config.metrics).toEqual({
      enabled: true,
      diskPaths: ["/"],
      sampleIntervalMs: 15_000,
      maxBufferedWindows: 60,
    });
  });

  it("can be turned off and pointed at other paths and a host name", () => {
    const config = AgentConfigSchema.parse({
      ...base,
      metrics: { enabled: false, host: "db-2", diskPaths: ["/", "/var/lib/mongo"] },
    });
    expect(config.metrics.enabled).toBe(false);
    expect(config.metrics.host).toBe("db-2");
    expect(config.metrics.diskPaths).toEqual(["/", "/var/lib/mongo"]);
  });
});
