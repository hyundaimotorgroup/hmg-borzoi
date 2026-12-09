import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ClusterHealthResponse } from "@/lib/metrics/cluster-health";
import { ClusterHealthIndicator } from "./ClusterHealthIndicator";

function healthyAssessment(validForMs: number): ClusterHealthResponse {
  return { observedAt: Date.now(), status: "healthy", score: 100, metrics: [], reasons: [], validForMs };
}

const stalledRequest: typeof fetch = (_url, init) => new Promise((_resolve, reject) => {
  init?.signal?.addEventListener("abort", () => reject(new DOMException("Request aborted", "AbortError")));
});

describe("ClusterHealthIndicator polling", () => {
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("shows assessment pending after a stalled request and recovers on the next poll", async () => {
    vi.useFakeTimers();
    const fetchHealth = vi.fn<typeof fetch>()
      .mockImplementationOnce(stalledRequest)
      .mockResolvedValueOnce(Response.json(healthyAssessment(60_000)));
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

  it("discards an assessment already expired when the delayed response body arrives", async () => {
    vi.useFakeTimers();
    const healthy = healthyAssessment(5_000);
    const response = Response.json(healthy);
    vi.spyOn(response, "json").mockImplementation(() => new Promise((resolve) => {
      setTimeout(() => resolve(healthy), 6_000);
    }));
    const fetchHealth = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(response)
      .mockResolvedValueOnce(Response.json(healthyAssessment(60_000)));
    vi.stubGlobal("fetch", fetchHealth);

    render(<ClusterHealthIndicator clusterId="cluster-1" compact />);

    await act(async () => vi.advanceTimersByTimeAsync(6_000));
    expect(screen.getByText("Assessment pending")).toBeVisible();
    expect(screen.getByText("Latest observation expired")).toBeVisible();
    expect(screen.queryByText("100/100")).not.toBeInTheDocument();
    expect(fetchHealth).toHaveBeenCalledTimes(1);

    await act(async () => vi.advanceTimersByTimeAsync(1_000));
    expect(fetchHealth).toHaveBeenCalledTimes(2);
    expect(screen.getByText("100/100")).toBeVisible();
  });

  it("expires a still-fresh delayed assessment before the minimum polling interval", async () => {
    vi.useFakeTimers();
    const fetchHealth = vi.fn<typeof fetch>()
      .mockImplementationOnce(() => new Promise((resolve) => {
        const response = Response.json(healthyAssessment(1_500));
        setTimeout(() => resolve(response), 800);
      }))
      .mockImplementationOnce(stalledRequest);
    vi.stubGlobal("fetch", fetchHealth);

    render(<ClusterHealthIndicator clusterId="cluster-1" />);

    await act(async () => vi.advanceTimersByTimeAsync(800));
    expect(screen.getByText("100/100")).toBeVisible();
    await act(async () => vi.advanceTimersByTimeAsync(699));
    expect(screen.getByText("100/100")).toBeVisible();
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(screen.getByText("Latest observation expired")).toBeVisible();
    expect(screen.queryByText("100/100")).not.toBeInTheDocument();
    expect(fetchHealth).toHaveBeenCalledTimes(1);

    await act(async () => vi.advanceTimersByTimeAsync(300));
    expect(fetchHealth).toHaveBeenCalledTimes(2);
  });

  it("expires the displayed assessment while a manual refresh is still running", async () => {
    vi.useFakeTimers();
    const fetchHealth = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json(healthyAssessment(5_000)))
      .mockImplementationOnce(stalledRequest);
    vi.stubGlobal("fetch", fetchHealth);

    const { rerender } = render(<ClusterHealthIndicator clusterId="cluster-1" />);
    await act(async () => vi.advanceTimersByTimeAsync(3_000));
    rerender(<ClusterHealthIndicator clusterId="cluster-1" refreshKey={1} />);
    expect(fetchHealth.mock.calls[1][0]).toBe("/api/clusters/cluster-1/health?refresh=1");

    await act(async () => vi.advanceTimersByTimeAsync(1_999));
    expect(screen.getByText("100/100")).toBeVisible();
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(screen.getByText("Latest observation expired")).toBeVisible();
    expect(screen.queryByText("100/100")).not.toBeInTheDocument();
    expect(fetchHealth.mock.calls[1][1]?.signal?.aborted).toBe(false);
  });
});
