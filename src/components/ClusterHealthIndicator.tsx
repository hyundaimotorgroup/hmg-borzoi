"use client";

import { useEffect, useState } from "react";
import { Badge } from "@/components/ui/badge";
import {
  CLUSTER_HEALTH_RULES,
  CLUSTER_HEALTH_TTL_MS,
  pendingClusterHealth,
  type ClusterHealth,
  type ClusterHealthReason,
  type ClusterHealthResponse,
  type HealthCollectionIssue,
  type HealthMetric,
} from "@/lib/metrics/cluster-health";

const grades = {
  healthy: { label: "Healthy", color: "border-green-200 bg-green-50 text-green-800 dark:border-green-800 dark:bg-green-950 dark:text-green-300" },
  warning: { label: "Warning", color: "border-amber-200 bg-amber-50 text-amber-800 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-300" },
  critical: { label: "Critical", color: "border-red-200 bg-red-50 text-red-800 dark:border-red-800 dark:bg-red-950 dark:text-red-300" },
  pending: { label: "Assessment pending", color: "border-slate-300 bg-slate-50 text-slate-700 dark:border-slate-600 dark:bg-slate-800 dark:text-slate-200" },
};

const metricLabels: Record<HealthMetric, string> = {
  disk: "Disk usage",
  replicationLag: "Replication lag",
  cpu: "CPU usage",
  memory: "Memory usage",
};

const issueLabels: Record<HealthCollectionIssue, string> = {
  permission: "Monitoring permission denied",
  connection: "Could not connect to ClickHouse",
  topology: "Incomplete cluster coverage",
  "topology-selection": "Set the ClickHouse cluster in connection settings",
  missing: "A required measurement is unavailable",
  stale: "Latest observation expired",
  query: "Could not collect cluster health",
  timeout: "Cluster health request timed out",
};

const HEALTH_REQUEST_TIMEOUT_MS = 25_000;
const formatNumber = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 });
const formatMeasurement = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2, roundingMode: "floor" });

function formatMetricValue(metric: HealthMetric, value: number) {
  return formatMeasurement.format(value) + (metric === "replicationLag" ? " s" : "%");
}

function formatReason(reason: ClusterHealthReason) {
  if (reason.type === "outage") {
    return reason.shards.length === 1
      ? "Shard " + reason.shards[0] + " is unavailable"
      : "Shards " + reason.shards.join(", ") + " are unavailable";
  }
  if (reason.type === "collection") {
    return reason.metric
      ? metricLabels[reason.metric] + " · " + issueLabels[reason.issue]
      : issueLabels[reason.issue];
  }
  const measurement = metricLabels[reason.metric] + " " + formatMetricValue(reason.metric, reason.value);
  const target = [reason.host, reason.disk].filter(Boolean).join(" / ");
  return measurement + (target ? " on " + target : "") +
    " (threshold ≥ " + formatMetricValue(reason.metric, reason.threshold) + ")";
}

function useClusterHealth(clusterId: string, refreshKey: number) {
  const [observation, setObservation] = useState<{
    clusterId: string;
    health: ClusterHealth;
    expiresAt: number | null;
  } | null>(null);
  const displayed = observation?.clusterId === clusterId ? observation : null;

  useEffect(() => {
    if (displayed?.expiresAt == null) return;
    const { expiresAt } = displayed;

    function expire() {
      if (performance.now() < expiresAt) return;
      setObservation((latest) => latest && latest === displayed
        ? { ...latest, health: pendingClusterHealth("stale"), expiresAt: null }
        : latest);
    }

    const timer = window.setTimeout(expire, Math.ceil(expiresAt - performance.now()));
    document.addEventListener("visibilitychange", expire);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", expire);
    };
  }, [displayed]);

  useEffect(() => {
    const controller = new AbortController();
    let timer: number;
    let nextCheck = 0;
    let running = false;

    async function refresh(force = false) {
      if (controller.signal.aborted || running) return;
      if (!force && document.visibilityState === "hidden") return;
      running = true;

      const startedAt = performance.now();
      let result: ClusterHealth;
      let responseDeadline: number | undefined;
      let timedOut = false;
      const request = new AbortController();
      const abortRequest = () => request.abort();
      controller.signal.addEventListener("abort", abortRequest, { once: true });
      const timeout = window.setTimeout(() => {
        timedOut = true;
        abortRequest();
      }, HEALTH_REQUEST_TIMEOUT_MS);
      try {
        const suffix = force ? "?refresh=1" : "";
        const response = await fetch("/api/clusters/" + encodeURIComponent(clusterId) + "/health" + suffix, {
          signal: request.signal,
          cache: "no-store",
        });
        if (response.status === 401 || response.status === 403) {
          result = pendingClusterHealth("permission");
        } else if (!response.ok) {
          result = pendingClusterHealth("query");
        } else {
          const { validForMs, ...assessment } = await response.json() as ClusterHealthResponse;
          result = assessment;
          // Using the request start accounts for transit and body parsing without comparing clocks.
          responseDeadline = startedAt + validForMs;
        }
      } catch {
        result = pendingClusterHealth(timedOut ? "timeout" : "connection");
      } finally {
        window.clearTimeout(timeout);
        controller.signal.removeEventListener("abort", abortRequest);
        running = false;
      }
      if (controller.signal.aborted) return;

      const now = performance.now();
      const remaining = responseDeadline === undefined
        ? CLUSTER_HEALTH_TTL_MS
        : Math.min(CLUSTER_HEALTH_TTL_MS, responseDeadline - now);
      const fresh = remaining > 0;
      setObservation({
        clusterId,
        health: fresh ? result : pendingClusterHealth("stale"),
        expiresAt: fresh && result.observedAt != null ? now + remaining : null,
      });

      const pollDelay = fresh ? Math.max(1_000, Math.ceil(remaining)) : 1_000;
      nextCheck = now + pollDelay;
      window.clearTimeout(timer);
      timer = window.setTimeout(() => void refresh(), pollDelay);
    }

    function refreshOnReturn() {
      if (document.visibilityState === "visible" && performance.now() >= nextCheck) void refresh();
    }

    void refresh(refreshKey > 0);
    document.addEventListener("visibilitychange", refreshOnReturn);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", refreshOnReturn);
    };
  }, [clusterId, refreshKey]);

  return displayed?.health ?? null;
}

function Assessment({ health }: { health: ClusterHealth | null }) {
  if (!health) return <span className="text-xs text-muted-foreground [overflow-wrap:anywhere]" role="status">Loading health…</span>;
  const grade = grades[health.status];
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-2" role="status">
      <span className="min-w-0 text-sm font-semibold tabular-nums [overflow-wrap:anywhere]">
        {health.score === null ? "—" : formatNumber.format(health.score) + "/100"}
      </span>
      <Badge variant="outline" className={"min-w-0 max-w-full shrink whitespace-normal [overflow-wrap:anywhere] " + grade.color}>
        {grade.label}
      </Badge>
    </div>
  );
}

export function ClusterHealthIndicator({ clusterId, compact = false, refreshKey = 0 }: {
  clusterId: string;
  compact?: boolean;
  refreshKey?: number;
}) {
  const health = useClusterHealth(clusterId, refreshKey);
  const mainReason = health?.reasons[0];
  if (compact) {
    return (
      <div className="min-w-0 space-y-1.5" aria-label="Cluster health">
        <Assessment health={health} />
        {mainReason && (
          <p className="truncate text-xs text-muted-foreground" title={formatReason(mainReason)}>
            {formatReason(mainReason)}
          </p>
        )}
      </div>
    );
  }

  const observedAt = health?.observedAt != null ? new Date(health.observedAt) : null;
  const criticalReasons = health?.reasons.filter((reason) => reason.type === "outage" || reason.type === "threshold");
  const collectionReason = health?.reasons.find((reason) => reason.type === "collection");
  const detailReasons = criticalReasons?.length ? [...criticalReasons] : mainReason ? [mainReason] : [];
  if (criticalReasons?.length && collectionReason) detailReasons.push(collectionReason);
  return (
    <section aria-label="Cluster health" className="@container min-w-0 space-y-3 rounded-lg border bg-card px-2 py-3 sm:px-4 [overflow-wrap:anywhere]">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-3">
          <h2 className="text-sm font-medium">Cluster health</h2>
          <Assessment health={health} />
        </div>
        {observedAt && (
          <p className="text-xs text-muted-foreground">
            Observed <time dateTime={observedAt.toISOString()}>{observedAt.toLocaleString()}</time>
          </p>
        )}
      </div>
      {detailReasons.map((reason) => {
        const label = formatReason(reason);
        return <p className="text-sm text-muted-foreground" key={label}>{label}</p>;
      })}
      {!!health?.metrics.length && (
        <dl className="grid gap-3 text-xs @min-[190px]:grid-cols-2 @min-[580px]:grid-cols-4">
          {health.metrics.map((metric) => {
            const rule = CLUSTER_HEALTH_RULES[metric.metric];
            const deduction = metric.deduction ?? 0;
            const threshold = deduction === rule.weight ? rule.severe : rule.warning;
            return (
              <div key={metric.metric} className="min-w-0">
                <dt className="text-muted-foreground">{metricLabels[metric.metric]}</dt>
                <dd className="mt-1 flex flex-wrap items-baseline gap-2 tabular-nums">
                  {metric.state === "observed" && <span>{formatMetricValue(metric.metric, metric.value)}</span>}
                  {metric.state === "not-applicable" && <span>Not applicable</span>}
                  {metric.state === "unavailable" && <span aria-label={issueLabels[metric.issue]} title={issueLabels[metric.issue]}>—</span>}
                  {metric.state === "observed" && (
                    <span className={deduction > 0 ? "font-medium text-amber-700 dark:text-amber-400" : "text-muted-foreground"}>
                      {deduction > 0 && "−"}{formatNumber.format(deduction)} pts
                    </span>
                  )}
                  {deduction > 0 && (
                    <span className="text-muted-foreground">≥ {formatMetricValue(metric.metric, threshold)}</span>
                  )}
                </dd>
              </div>
            );
          })}
        </dl>
      )}
    </section>
  );
}
