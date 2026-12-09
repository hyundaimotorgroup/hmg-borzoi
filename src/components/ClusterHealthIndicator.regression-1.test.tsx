import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { evaluateClusterHealth } from "@/lib/metrics/cluster-health";
import { ClusterHealthIndicator } from "./ClusterHealthIndicator";

describe("ClusterHealthIndicator threshold display", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  // Regression: ISSUE-001 — a value below the threshold appeared to reach it.
  // Found by /qa on 2026-12-09
  // Report: .gstack/qa-reports/qa-report-127-0-0-1-2026-12-09.md
  it.each([
    [94.999, 94.99, "80/100", "Warning"],
    [97.999, 97.99, "60/100", "Warning"],
    [98, 98, "60/100", "Critical"],
  ])("shows the disk observation %s without crossing a threshold", async (value, visible, score, grade) => {
    const observedAt = Date.now();
    const health = evaluateClusterHealth({
      observedAt,
      unavailableShards: [],
      metrics: {
        disk: { state: "observed", value },
        replicationLag: { state: "not-applicable" },
        cpu: { state: "observed", value: 20 },
        memory: { state: "observed", value: 20 },
      },
    }, observedAt);
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ ...health, validForMs: 60_000 })));

    render(<ClusterHealthIndicator clusterId="cluster-1" />);

    const formatted = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 }).format(visible);
    expect(await screen.findByText(grade)).toBeVisible();
    expect(screen.getByText(score)).toBeVisible();
    expect(screen.getByText(formatted + "%", { exact: true })).toBeVisible();
  });
});
