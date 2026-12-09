import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ClusterHealthResponse } from "@/lib/metrics/cluster-health";
import { ClusterHealthIndicator } from "./ClusterHealthIndicator";

describe("ClusterHealthIndicator request timeout", () => {
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  // Regression: ISSUE-002 — an unanswered request left the health panel loading.
  // Found by /qa on 2026-12-09
  // Report: .gstack/qa-reports/qa-report-127-0-0-1-2026-12-09.md
  it("shows assessment pending after a stalled request and recovers on the next poll", async () => {
    vi.useFakeTimers();
    const healthy: ClusterHealthResponse = {
      observedAt: Date.now(), status: "healthy", score: 100, metrics: [], reasons: [], validForMs: 60_000,
    };
    const fetchHealth = vi.fn<typeof fetch>()
      .mockImplementationOnce((_url, init) => new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new DOMException("Request aborted", "AbortError")));
      }))
      .mockResolvedValueOnce(Response.json(healthy));
    vi.stubGlobal("fetch", fetchHealth);

    render(<ClusterHealthIndicator clusterId="cluster-1" />);

    await act(async () => vi.advanceTimersByTimeAsync(24_999));
    expect(screen.getByText("Loading health…")).toBeVisible();
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(fetchHealth.mock.calls[0][1]?.signal?.aborted).toBe(true);
    expect(screen.getByText("Assessment pending")).toBeVisible();
    expect(screen.getByText("Cluster health request timed out")).toBeVisible();
    expect(fetchHealth).toHaveBeenCalledTimes(1);

    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    expect(fetchHealth).toHaveBeenCalledTimes(2);
    expect(screen.getByText("Healthy")).toBeVisible();
    expect(screen.getByText("100/100")).toBeVisible();
  });
});
