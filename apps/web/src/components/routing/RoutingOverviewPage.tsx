import type { RoutingWindow } from "@t3tools/contracts";
import { T, useGT, useLocale } from "gt-react";
import { CircleAlertIcon } from "lucide-react";
import { useState } from "react";

import { usePrimarySettings } from "../../hooks/useSettings";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { resolveHour12 } from "../../timestampFormat";
import { AppRouteModal, AppRouteModalClose } from "../AppRouteModal";
import { Alert, AlertDescription, AlertTitle } from "../ui/alert";
import { Button } from "../ui/button";
import { RefreshIcon } from "../ui/refresh-icon";
import { ScrollArea } from "../ui/scroll-area";
import { Skeleton } from "../ui/skeleton";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import {
  WorkspaceBreadcrumb,
  WorkspaceBreadcrumbItem,
  WorkspaceBreadcrumbText,
} from "../WorkspaceBreadcrumb";
import { WorkspacePageContainer } from "../WorkspacePageContainer";
import { RoutingConfigViewer } from "./RoutingConfigViewer";
import { RoutingKpiStrip } from "./RoutingKpiStrip";
import { RoutingSankey } from "./RoutingSankey";
import { RoutingUsageMonitorCard } from "./RoutingUsageMonitorCard";
import {
  refreshRoutingConfig,
  refreshRoutingOverview,
  refreshRoutingUsage,
  useRoutingConfig,
  useRoutingOverview,
} from "./routingClient";
import { formatRoutingTime } from "./routingFormat";

const ROUTING_WINDOWS: ReadonlyArray<RoutingWindow> = ["24h", "72h", "7d"];

type RoutingView = "overview" | "config";

function isRoutingWindow(value: string | undefined): value is RoutingWindow {
  return ROUTING_WINDOWS.some((option) => option === value);
}

function isRoutingView(value: string | undefined): value is RoutingView {
  return value === "overview" || value === "config";
}

/** The Arbiter dashboard at `/routing`: totals, the routing flow, and the live config. */
export function RoutingOverviewPage() {
  const gt = useGT();
  const locale = useLocale();
  const hour12 = usePrimarySettings((settings) => resolveHour12(settings.timestampFormat));
  const environmentId = usePrimaryEnvironmentId();
  const [routingWindow, setRoutingWindow] = useState<RoutingWindow>("24h");
  const [view, setView] = useState<RoutingView>("overview");
  const overview = useRoutingOverview(
    environmentId,
    routingWindow,
    gt`Could not load the routing overview.`,
  );
  const config = useRoutingConfig(environmentId, gt`Could not read the routing config.`);
  const isRefreshing = view === "overview" ? overview.isPending : config.isPending;

  const refresh = () => {
    if (environmentId === null) return;
    if (view === "overview") {
      refreshRoutingOverview(environmentId, routingWindow);
      refreshRoutingUsage(environmentId);
    } else {
      refreshRoutingConfig(environmentId);
      refreshRoutingUsage(environmentId);
    }
  };
  const windowLabel = (option: RoutingWindow) => {
    switch (option) {
      case "24h":
        return gt({ context: "time window: the last 24 hours" })`24h`;
      case "72h":
        return gt({ context: "time window: the last 72 hours" })`72h`;
      case "7d":
        return gt({ context: "time window: the last 7 days" })`7d`;
    }
  };

  return (
    <AppRouteModal label={gt`Routing`}>
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <header className="flex min-h-12 shrink-0 flex-wrap items-center gap-2 border-b py-2 ps-5 pe-2">
          <WorkspaceBreadcrumb ariaLabel={gt`Routing breadcrumb`} className="min-w-0">
            <WorkspaceBreadcrumbItem current>
              <h1>
                <WorkspaceBreadcrumbText>
                  <T context="page title: the Arbiter model routing dashboard">Routing</T>
                </WorkspaceBreadcrumbText>
              </h1>
            </WorkspaceBreadcrumbItem>
          </WorkspaceBreadcrumb>
          <div className="ms-auto flex shrink-0 flex-wrap items-center justify-end gap-2">
            <ToggleGroup
              aria-label={gt`Routing view`}
              variant="segmented"
              value={[view]}
              onValueChange={(next) => {
                const value = next[0];
                if (isRoutingView(value)) setView(value);
              }}
            >
              <Toggle value="overview">
                <T>Overview</T>
              </Toggle>
              <Toggle value="config">
                <T context="tab showing the routing configuration file">Config</T>
              </Toggle>
            </ToggleGroup>
            {view === "overview" ? (
              <ToggleGroup
                aria-label={gt`Routing period`}
                variant="segmented"
                value={[routingWindow]}
                onValueChange={(next) => {
                  const value = next[0];
                  if (isRoutingWindow(value)) setRoutingWindow(value);
                }}
              >
                {ROUTING_WINDOWS.map((option) => (
                  <Toggle key={option} value={option}>
                    {windowLabel(option)}
                  </Toggle>
                ))}
              </ToggleGroup>
            ) : null}
            <Button
              onClick={refresh}
              aria-label={
                view === "overview" ? gt`Refresh routing overview` : gt`Refresh routing config`
              }
              aria-busy={isRefreshing}
              disabled={environmentId === null || isRefreshing}
              size="icon-sm"
              variant="ghost"
            >
              <RefreshIcon size="sm" refreshing={isRefreshing} />
            </Button>
          </div>
          <AppRouteModalClose />
        </header>

        <ScrollArea className="min-h-0 flex-1" observeContent>
          <WorkspacePageContainer width="wide">
            {environmentId === null ? (
              <p className="text-sm text-muted-foreground">
                <T>Connect an environment to see routing.</T>
              </p>
            ) : view === "config" ? (
              <RoutingConfigViewer
                environmentId={environmentId}
                onReloaded={() => refreshRoutingOverview(environmentId, routingWindow)}
              />
            ) : !overview.canRead ? (
              <p className="text-sm text-muted-foreground">
                <T>You need diagnostics access on this environment to see routing.</T>
              </p>
            ) : overview.data === null ? (
              overview.error !== null ? (
                <Alert variant="error">
                  <CircleAlertIcon />
                  <AlertTitle>
                    <T>Routing overview unavailable</T>
                  </AlertTitle>
                  <AlertDescription>{overview.error}</AlertDescription>
                </Alert>
              ) : (
                <div className="flex flex-col gap-4">
                  <Skeleton className="h-20 w-full" />
                  <Skeleton className="h-80 w-full" />
                </div>
              )
            ) : (
              <div className="flex flex-col gap-6">
                {overview.error !== null ? (
                  <Alert variant="warning">
                    <CircleAlertIcon />
                    <AlertTitle>
                      <T>Showing the last loaded overview</T>
                    </AlertTitle>
                    <AlertDescription>{overview.error}</AlertDescription>
                  </Alert>
                ) : null}
                <RoutingKpiStrip kpis={overview.data.kpis} />
                <RoutingUsageMonitorCard environmentId={environmentId} />
                <section aria-labelledby="routing-flow-heading" className="flex flex-col gap-3">
                  <div className="flex flex-wrap items-baseline justify-between gap-2">
                    <h2 id="routing-flow-heading" className="text-sm font-medium">
                      <T>Requested alias to resolved model</T>
                    </h2>
                    <span className="text-xs text-muted-foreground">
                      {gt`Updated ${{ time: formatRoutingTime(overview.data.generatedAt, hour12, locale) }} · config ${{ epoch: overview.data.configEpoch }}`}
                    </span>
                  </div>
                  <RoutingSankey environmentId={environmentId} edges={overview.data.edges} />
                </section>
              </div>
            )}
          </WorkspacePageContainer>
        </ScrollArea>
      </div>
    </AppRouteModal>
  );
}
