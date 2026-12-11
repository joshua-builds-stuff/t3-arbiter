import type {
  EnvironmentId,
  RoutingProviderUsageSummary,
  RoutingUsageResponse,
} from "@t3tools/contracts";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { T, useGT, useLocale, useMessages } from "gt-react";
import { CircleAlertIcon } from "lucide-react";
import { useState } from "react";

import { usePrimarySettings } from "../../hooks/useSettings";
import { resolveHour12 } from "../../timestampFormat";
import { Alert, AlertDescription, AlertTitle } from "../ui/alert";
import { Button } from "../ui/button";
import { RefreshIcon } from "../ui/refresh-icon";
import { Skeleton } from "../ui/skeleton";
import { toastManager } from "../ui/toast";
import { refreshRoutingUsage, requestRefreshRoutingUsage, useRoutingUsage } from "./routingClient";
import { formatRoutingTime } from "./routingFormat";

function formatPercent(value: number): string {
  return Number.isInteger(value) ? `${value}%` : `${value.toFixed(1)}%`;
}

function headroomBarClass(
  remainingPercent: number | null,
  status: RoutingProviderUsageSummary["status"],
): string {
  if (status === "exhausted" || status === "cooling_down") return "bg-destructive";
  if (remainingPercent === null) return "bg-muted-foreground/30";
  if (remainingPercent >= 50) return "bg-success";
  if (remainingPercent >= 20) return "bg-warning";
  return "bg-destructive";
}

function statusPillClass(status: RoutingProviderUsageSummary["status"]): string {
  switch (status) {
    case "ok":
      return "border-success/30 bg-success/10 text-success-foreground";
    case "cooling_down":
      return "border-warning/30 bg-warning/10 text-warning-foreground";
    case "exhausted":
      return "border-destructive/30 bg-destructive/10 text-destructive";
    case "unavailable":
    case "unmeasured":
      return "border-border bg-muted text-muted-foreground";
  }
}

function ProviderUsageRow(props: {
  provider: RoutingProviderUsageSummary;
  hour12: boolean;
  locale: string;
}) {
  const gt = useGT();
  const { provider } = props;
  const statusLabel = (() => {
    switch (provider.status) {
      case "ok":
        return gt`Ready`;
      case "cooling_down":
        return gt`Cooling down`;
      case "exhausted":
        return gt`Exhausted`;
      case "unmeasured":
        return gt`Unmeasured`;
      case "unavailable":
        return gt`Unavailable`;
    }
  })();

  const distinctModelOverrides = provider.models.filter(
    (entry) =>
      entry.remainingPercent !== null && entry.remainingPercent !== provider.remainingPercent,
  );
  const resetTimestamp =
    provider.bindingWindowResetsAt !== null &&
    Number.isFinite(Date.parse(provider.bindingWindowResetsAt))
      ? Date.parse(provider.bindingWindowResetsAt)
      : null;

  return (
    <div className="flex flex-col gap-2 border-b px-4 py-3 last:border-b-0">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <span className="truncate text-sm font-medium">{provider.displayName}</span>
          <span className="font-mono text-2xs text-muted-foreground">{provider.provider}</span>
          <span
            className={`inline-flex items-center rounded-full border px-2 py-0.5 text-2xs font-medium ${statusPillClass(provider.status)}`}
          >
            {statusLabel}
          </span>
          {provider.stale ? (
            <span className="inline-flex items-center rounded-full border border-warning/30 bg-warning/10 px-2 py-0.5 text-2xs font-medium text-warning-foreground">
              <T>Stale</T>
            </span>
          ) : null}
        </div>
        <div className="flex items-center gap-2 text-xs tabular-nums">
          {provider.remainingPercent !== null ? (
            <>
              <span className="font-semibold text-foreground">
                {gt`${{ percent: formatPercent(provider.remainingPercent) }} left`}
              </span>
              {provider.bindingWindowLabel ? (
                <span className="text-muted-foreground">({provider.bindingWindowLabel})</span>
              ) : null}
            </>
          ) : (
            <span className="text-muted-foreground">
              {provider.billing === "metered" ? <T>Metered</T> : <T>No quota data</T>}
            </span>
          )}
        </div>
      </div>

      <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
        <div
          className={`h-full rounded-full transition-all ${headroomBarClass(provider.remainingPercent, provider.status)}`}
          style={{
            width: `${provider.remainingPercent === null ? 0 : Math.max(0, Math.min(100, provider.remainingPercent))}%`,
          }}
        />
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 text-2xs text-muted-foreground">
        <div className="flex flex-wrap items-center gap-1.5">
          {provider.windows.map((window) => (
            <span
              key={window.id}
              className="inline-flex items-center gap-1 rounded border bg-muted/40 px-1.5 py-0.5 tabular-nums"
            >
              <span>{window.label}:</span>
              <span className="font-medium text-foreground">
                {formatPercent(window.remainingPercent)}
              </span>
            </span>
          ))}
          {distinctModelOverrides.map((entry) => (
            <span
              key={entry.model}
              className="inline-flex items-center gap-1 rounded border border-primary/25 bg-primary/5 px-1.5 py-0.5 font-mono tabular-nums"
            >
              <span>{entry.model}:</span>
              <span className="font-medium text-foreground">
                {entry.remainingPercent !== null ? formatPercent(entry.remainingPercent) : "-"}
              </span>
            </span>
          ))}
        </div>
        <div className="flex items-center gap-2 tabular-nums">
          {provider.cooldownUntil !== null ? (
            <span className="text-warning-foreground">
              {gt`Cooldown until ${{ time: formatRoutingTime(provider.cooldownUntil, props.hour12, props.locale) }}`}
            </span>
          ) : resetTimestamp !== null ? (
            <span>
              {gt`Resets ${{ time: formatRoutingTime(resetTimestamp, props.hour12, props.locale) }}`}
            </span>
          ) : null}
        </div>
      </div>
    </div>
  );
}

/** Live provider quota monitor showing remaining headroom used by usage-balanced routing. */
export function RoutingUsageMonitorCard(props: { environmentId: EnvironmentId }) {
  const gt = useGT();
  const locale = useLocale();
  const resolve = useMessages();
  const hour12 = usePrimarySettings((settings) => resolveHour12(settings.timestampFormat));
  const usage = useRoutingUsage(props.environmentId, gt`Could not load provider usage.`);
  const [freshData, setFreshData] = useState<RoutingUsageResponse | null>(null);
  const [refreshing, setRefreshing] = useState(false);

  const data =
    freshData !== null && (usage.data === null || freshData.checkedAt >= usage.data.checkedAt)
      ? freshData
      : usage.data;

  const handleRefresh = async () => {
    if (refreshing) return;
    setRefreshing(true);
    try {
      const updated = await requestRefreshRoutingUsage(props.environmentId);
      setFreshData(updated);
      refreshRoutingUsage(props.environmentId);
    } catch (error) {
      toastManager.add({
        type: "error",
        title: gt`Could not refresh provider usage`,
        description:
          (error instanceof Error ? thrownErrorMessage(error, resolve) : null) ??
          gt`Could not reach the routing service.`,
      });
    } finally {
      setRefreshing(false);
    }
  };

  if (!usage.canRead) return null;

  if (data === null) {
    if (usage.error !== null) {
      return (
        <Alert variant="warning">
          <CircleAlertIcon />
          <AlertTitle>
            <T>Provider usage monitor unavailable</T>
          </AlertTitle>
          <AlertDescription>{usage.error}</AlertDescription>
        </Alert>
      );
    }
    return <Skeleton className="h-32 w-full" />;
  }

  return (
    <section className="min-w-0 overflow-hidden rounded-xl border bg-card text-card-foreground">
      <header className="flex flex-wrap items-center justify-between gap-2 border-b px-4 py-3">
        <div className="min-w-0 space-y-0.5">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-sm font-semibold">
              <T>Provider usage monitor</T>
            </h3>
            {data.balanceUsage ? (
              <span className="inline-flex items-center rounded-full border border-success/30 bg-success/10 px-2 py-0.5 text-2xs font-medium text-success-foreground">
                {gt`Balancing (${{ delta: data.balanceUsageDeltaPercent }}% delta)`}
              </span>
            ) : (
              <span className="inline-flex items-center rounded-full border bg-muted px-2 py-0.5 text-2xs font-medium text-muted-foreground">
                <T>Monitoring only</T>
              </span>
            )}
          </div>
          <p className="text-xs text-muted-foreground">
            {data.balanceUsage
              ? gt`Updated ${{ time: formatRoutingTime(data.checkedAt, hour12, locale) }} · polls every ${{ minutes: Math.max(1, Math.round(data.pollIntervalMs / 60_000)) }}m and after completed turns`
              : gt`Updated ${{ time: formatRoutingTime(data.checkedAt, hour12, locale) }} · enable Balance usage above to shift traffic across providers automatically`}
          </p>
        </div>
        <Button
          size="compact"
          variant="outline"
          disabled={refreshing || usage.isPending}
          aria-busy={refreshing || usage.isPending}
          onClick={() => void handleRefresh()}
        >
          <RefreshIcon size="xs" refreshing={refreshing || usage.isPending} />
          <T>Refresh usage</T>
        </Button>
      </header>

      {data.providers.length === 0 ? (
        <p className="px-4 py-3 text-xs text-muted-foreground">
          <T>No configured routing providers found.</T>
        </p>
      ) : (
        <div>
          {data.providers.map((provider) => (
            <ProviderUsageRow
              key={provider.provider}
              provider={provider}
              hour12={hour12}
              locale={locale}
            />
          ))}
        </div>
      )}
    </section>
  );
}
