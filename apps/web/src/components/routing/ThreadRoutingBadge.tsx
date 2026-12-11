import type {
  EnvironmentId,
  RoutingAxes,
  ThreadId,
  ThreadRoutingEventSummary,
} from "@t3tools/contracts";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { formatTokens, formatUsd } from "@t3tools/shared/usageFormat";
import { T, useGT, useLocale, Var } from "gt-react";
import { RouteIcon } from "lucide-react";
import { useEffect, type ReactNode } from "react";

import { usePrimarySettings } from "../../hooks/useSettings";
import { useThreadShell } from "../../state/entities";
import { resolveHour12 } from "../../timestampFormat";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { refreshThreadRouting, useThreadRouting } from "./routingClient";
import { formatRoutingTime, formatRoutingTarget } from "./routingFormat";

const RECENT_RUN_LIMIT = 5;

/**
 * Shows which model Arbiter picked for a thread, next to its title. Renders nothing for a thread
 * Arbiter never routed, or when the environment has no routing endpoints.
 */
export function ThreadRoutingBadge(props: { environmentId: EnvironmentId; threadId: ThreadId }) {
  const gt = useGT();
  const locale = useLocale();
  const hour12 = usePrimarySettings((settings) => resolveHour12(settings.timestampFormat));
  const thread = useThreadShell(scopeThreadRef(props.environmentId, props.threadId));
  const routing = useThreadRouting(props.environmentId, props.threadId);
  // A new run, a finished one, or a model the server committed may carry a new decision.
  const revision = [
    thread?.latestRun?.runId ?? "",
    thread?.latestRun?.completedAt ?? "",
    thread?.modelSelection.instanceId ?? "",
    thread?.modelSelection.model ?? "",
  ].join("|");
  const { environmentId, threadId } = props;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- refetches the thread's routing decision whenever its latest run or committed model changes
  useEffect(() => {
    if (revision === "|||") return;
    refreshThreadRouting(environmentId, threadId);
  }, [environmentId, threadId, revision]);

  const current = routing?.current ?? null;
  if (current === null) return null;
  const target = formatRoutingTarget(current.resolvedProvider, current.resolvedModel);
  const recentEvents = (routing?.recentEvents ?? []).slice(0, RECENT_RUN_LIMIT);

  return (
    <Popover>
      <PopoverTrigger
        render={
          <button
            type="button"
            data-thread-routing-badge
            aria-label={gt`Arbiter routed this thread to ${{ target }}: ${{ rationale: current.rationale }}`}
            className="inline-flex h-5 max-w-56 shrink-0 items-center gap-1 rounded-sm border border-border/70 bg-muted/40 px-1.5 text-2xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          />
        }
      >
        <RouteIcon aria-hidden className="size-3 shrink-0" />
        <span className="min-w-0 truncate">
          <T context="thread header badge: Arbiter picked the model, followed by why">
            Arbiter · <Var>{current.rationale || target}</Var>
          </T>
        </span>
      </PopoverTrigger>
      <PopoverPopup align="start" padding="compact">
        <div className="flex w-80 max-w-full flex-col gap-3 text-xs">
          <div className="flex items-center gap-1.5 text-sm font-medium">
            <RouteIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
            <T>Routed by Arbiter</T>
          </div>
          <dl className="flex flex-col gap-1">
            <RoutingDetailRow label={gt`Requested`}>{current.lastAlias}</RoutingDetailRow>
            <RoutingDetailRow label={gt`Resolved to`}>{target}</RoutingDetailRow>
            <RoutingAxesRows axes={current.axes} />
            <RoutingDetailRow label={gt`Decided`}>
              {formatRoutingTime(current.updatedAt, hour12, locale)}
            </RoutingDetailRow>
          </dl>
          {current.rationale ? (
            <div className="flex flex-col gap-1">
              <div className="font-medium text-muted-foreground">
                <T>Rationale</T>
              </div>
              <p className="whitespace-pre-wrap break-words text-foreground">{current.rationale}</p>
            </div>
          ) : null}
          {recentEvents.length > 0 ? (
            <div className="flex flex-col gap-1">
              <div className="font-medium text-muted-foreground">
                <T>Recent routed runs</T>
              </div>
              <ul className="flex flex-col gap-1">
                {recentEvents.map((event) => (
                  <RecentRoutedRun key={event.runId} event={event} hour12={hour12} />
                ))}
              </ul>
            </div>
          ) : null}
        </div>
      </PopoverPopup>
    </Popover>
  );
}

function RoutingDetailRow(props: { label: string; children: ReactNode }) {
  return (
    <div className="flex min-w-0 gap-3">
      <dt className="w-24 shrink-0 text-muted-foreground">{props.label}</dt>
      <dd className="min-w-0 flex-1 truncate text-foreground">{props.children}</dd>
    </div>
  );
}

function RoutingAxesRows(props: { axes: RoutingAxes | undefined }) {
  const gt = useGT();
  const axes = props.axes;
  if (axes === undefined) return null;
  return (
    <>
      {axes.domain ? <RoutingDetailRow label={gt`Domain`}>{axes.domain}</RoutingDetailRow> : null}
      {axes.difficulty ? (
        <RoutingDetailRow label={gt`Difficulty`}>{axes.difficulty}</RoutingDetailRow>
      ) : null}
      {axes.capabilities && axes.capabilities.length > 0 ? (
        <RoutingDetailRow label={gt`Capabilities`}>{axes.capabilities.join(", ")}</RoutingDetailRow>
      ) : null}
      {axes.tags && axes.tags.length > 0 ? (
        <RoutingDetailRow label={gt`Tags`}>{axes.tags.join(", ")}</RoutingDetailRow>
      ) : null}
    </>
  );
}

function RecentRoutedRun(props: { event: ThreadRoutingEventSummary; hour12: boolean }) {
  const gt = useGT();
  const locale = useLocale();
  const { event } = props;
  const tokens = event.inputTokens + event.outputTokens;
  return (
    <li className="flex flex-col rounded-md bg-muted/40 px-2 py-1">
      <div className="flex min-w-0 items-center gap-1">
        <span className="shrink-0 font-medium">{event.requestedAlias}</span>
        <span aria-hidden className="shrink-0 text-muted-foreground">
          →
        </span>
        <span className="min-w-0 truncate">
          {formatRoutingTarget(event.resolvedProvider, event.resolvedModel)}
        </span>
      </div>
      <div className="flex min-w-0 flex-wrap gap-x-2 text-muted-foreground">
        <span>{formatRoutingTime(event.ts, props.hour12, locale)}</span>
        <span>{event.status}</span>
        <span>{gt`${{ tokens: formatTokens(tokens, locale) }} tokens`}</span>
        <span>{formatUsd(event.actualCostUsd, locale)}</span>
      </div>
    </li>
  );
}
