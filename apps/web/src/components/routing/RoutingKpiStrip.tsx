import type { RoutingOverviewKpis } from "@t3tools/contracts";
import { formatCount, formatPercent, formatTokens, formatUsd } from "@t3tools/shared/usageFormat";
import { useGT, useLocale } from "gt-react";
import { InfoIcon } from "lucide-react";
import type { ReactNode } from "react";

import { SharedTooltipTrigger } from "../ui/shared-tooltip";

/** The six headline numbers for the selected window, as stat tiles. */
export function RoutingKpiStrip(props: { kpis: RoutingOverviewKpis }) {
  const gt = useGT();
  const locale = useLocale();
  const { kpis } = props;
  const coverage = kpis.usageCoverage;
  const coverageNote =
    coverage.totalRequests === 0
      ? gt`No requests in this window.`
      : gt`Token usage was reported for ${{ reported: formatCount(coverage.reportedRequests, locale) }} of ${{ total: formatCount(coverage.totalRequests, locale) }} requests. The hit rate covers those requests only.`;
  return (
    <div
      role="list"
      aria-label={gt`Routing totals`}
      className="grid grid-cols-2 gap-2 sm:grid-cols-3 xl:grid-cols-6"
    >
      <KpiTile label={gt`Requests`} value={formatCount(kpis.requests, locale)} />
      <KpiTile label={gt`Threads`} value={formatCount(kpis.sessions, locale)} />
      <KpiTile
        label={gt`Tokens`}
        value={formatTokens(kpis.tokens, locale)}
        detail={gt`${{ input: formatTokens(kpis.inputTokens, locale) }} in · ${{ output: formatTokens(kpis.outputTokens, locale) }} out`}
      />
      <KpiTile
        label={gt`Cost`}
        value={formatUsd(kpis.actualCostUsd, locale)}
        detail={gt`${{ virtual: formatUsd(kpis.virtualCostUsd, locale) }} at list prices`}
      />
      <KpiTile
        label={gt`Cache hit`}
        value={kpis.cacheHitRate === null ? "-" : formatPercent(kpis.cacheHitRate, 1, locale)}
        info={coverageNote}
        detail={
          coverage.totalRequests === 0
            ? null
            : gt`${{ share: formatPercent(coverage.reportedRequests / coverage.totalRequests, 0, locale) }} usage coverage`
        }
      />
      <KpiTile label={gt`Error rate`} value={formatPercent(kpis.errorRate, 1, locale)} />
    </div>
  );
}

function KpiTile(props: {
  label: string;
  value: string;
  detail?: string | null;
  info?: ReactNode;
}) {
  return (
    <div role="listitem" className="flex min-w-0 flex-col gap-1 rounded-lg border px-3 py-2.5">
      <div className="flex min-w-0 items-center gap-1 text-xs text-muted-foreground">
        <span className="truncate">{props.label}</span>
        {props.info ? (
          <SharedTooltipTrigger
            label={props.info}
            render={
              <button
                type="button"
                aria-label={typeof props.info === "string" ? props.info : props.label}
                className="inline-flex shrink-0 items-center rounded-sm text-muted-foreground hover:text-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
              />
            }
          >
            <InfoIcon aria-hidden className="size-3.5" />
          </SharedTooltipTrigger>
        ) : null}
      </div>
      <div className="truncate text-xl font-semibold tabular-nums">{props.value}</div>
      {props.detail ? (
        <div className="truncate text-xs text-muted-foreground tabular-nums">{props.detail}</div>
      ) : null}
    </div>
  );
}
