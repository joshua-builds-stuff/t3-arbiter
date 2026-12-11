import { AuthSettingsWriteScope, type EnvironmentId } from "@t3tools/contracts";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { T, useGT, useLocale, useMessages } from "gt-react";
import { CircleAlertIcon, RotateCwIcon } from "lucide-react";
import { useState } from "react";

import { usePrimarySettings } from "../../hooks/useSettings";
import { useEnvironmentScope } from "../../state/session";
import { resolveHour12 } from "../../timestampFormat";
import { Alert, AlertDescription, AlertTitle } from "../ui/alert";
import { Button } from "../ui/button";
import { Skeleton } from "../ui/skeleton";
import { toastManager } from "../ui/toast";
import {
  refreshRoutingAliases,
  refreshRoutingConfig,
  requestReloadRoutingConfig,
  useRoutingConfig,
} from "./routingClient";
import { formatRoutingTime } from "./routingFormat";

type ReloadStatus =
  | { readonly phase: "idle" }
  | { readonly phase: "reloading" }
  | { readonly phase: "done"; readonly ok: boolean; readonly message: string };

/** The live `routing.yaml`, read-only, with a reload that re-reads it from disk. */
export function RoutingConfigViewer(props: {
  environmentId: EnvironmentId | null;
  onReloaded?: () => void;
}) {
  const gt = useGT();
  const locale = useLocale();
  const resolve = useMessages();
  const hour12 = usePrimarySettings((settings) => resolveHour12(settings.timestampFormat));
  const config = useRoutingConfig(props.environmentId, gt`Could not read the routing config.`);
  const canReload = useEnvironmentScope(props.environmentId, AuthSettingsWriteScope);
  const [reloadStatus, setReloadStatus] = useState<ReloadStatus>({ phase: "idle" });

  const reload = async () => {
    const environmentId = props.environmentId;
    if (environmentId === null || reloadStatus.phase === "reloading") return;
    setReloadStatus({ phase: "reloading" });
    try {
      const result = await requestReloadRoutingConfig(environmentId);
      const message = result.ok
        ? gt`Reloaded. Config epoch ${{ epoch: result.configEpoch }}.`
        : (result.error ?? gt`The routing config was not reloaded.`);
      setReloadStatus({ phase: "done", ok: result.ok, message });
      toastManager.add(
        result.ok
          ? { type: "success", title: gt`Routing config reloaded` }
          : { type: "error", title: gt`Routing config not reloaded`, description: message },
      );
    } catch (error) {
      const message =
        (error instanceof Error ? thrownErrorMessage(error, resolve) : null) ??
        gt`Could not reach the routing service.`;
      setReloadStatus({ phase: "done", ok: false, message });
      toastManager.add({
        type: "error",
        title: gt`Routing config not reloaded`,
        description: message,
      });
    }
    refreshRoutingConfig(environmentId);
    refreshRoutingAliases(environmentId);
    props.onReloaded?.();
  };

  if (!config.canRead) {
    return (
      <p className="text-sm text-muted-foreground">
        <T>You need diagnostics access on this environment to see the routing config.</T>
      </p>
    );
  }
  if (config.error !== null && config.data === null) {
    return (
      <Alert variant="error">
        <CircleAlertIcon />
        <AlertTitle>
          <T>Routing config unavailable</T>
        </AlertTitle>
        <AlertDescription>{config.error}</AlertDescription>
      </Alert>
    );
  }
  const data = config.data;
  if (data === null) {
    return (
      <div className="flex flex-col gap-3">
        <Skeleton className="h-16 w-full" />
        <Skeleton className="h-64 w-full" />
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-4">
      {data.lastError !== null ? (
        <Alert variant="error">
          <CircleAlertIcon />
          <AlertTitle>
            <T>The last edit to routing.yaml did not load</T>
          </AlertTitle>
          <AlertDescription>
            <span className="whitespace-pre-wrap break-words">{data.lastError}</span>
            {data.lastErrorAt !== null ? (
              <span>
                {gt`Failed ${{ time: formatRoutingTime(data.lastErrorAt, hour12, locale) }}. Arbiter keeps routing with the last valid config.`}
              </span>
            ) : null}
          </AlertDescription>
        </Alert>
      ) : null}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <dl className="flex min-w-0 flex-col gap-1 text-xs">
          <div className="flex min-w-0 gap-3">
            <dt className="w-20 shrink-0 text-muted-foreground">
              <T>File</T>
            </dt>
            <dd className="min-w-0 break-all font-mono">{data.filePath}</dd>
          </div>
          <div className="flex min-w-0 gap-3">
            <dt className="w-20 shrink-0 text-muted-foreground">
              <T>Epoch</T>
            </dt>
            <dd className="min-w-0 break-all font-mono">{data.configEpoch}</dd>
          </div>
          <div className="flex min-w-0 gap-3">
            <dt className="w-20 shrink-0 text-muted-foreground">
              <T>Loaded</T>
            </dt>
            <dd className="min-w-0">{formatRoutingTime(data.loadedAt, hour12, locale)}</dd>
          </div>
        </dl>
        <div className="flex flex-col items-end gap-1">
          <Button
            size="compact"
            variant="outline"
            disabled={!canReload || reloadStatus.phase === "reloading"}
            aria-busy={reloadStatus.phase === "reloading"}
            onClick={() => void reload()}
          >
            <RotateCwIcon />
            <T>Reload config</T>
          </Button>
          {!canReload ? (
            <span className="text-xs text-muted-foreground">
              <T>Reloading needs settings access.</T>
            </span>
          ) : reloadStatus.phase === "done" ? (
            <span
              role="status"
              className={
                reloadStatus.ok ? "text-xs text-muted-foreground" : "text-xs text-destructive"
              }
            >
              {reloadStatus.message}
            </span>
          ) : null}
        </div>
      </div>
      <pre
        aria-label={gt`routing.yaml contents`}
        className="max-h-128 overflow-auto rounded-lg border bg-muted/40 p-3 font-mono text-xs leading-5 whitespace-pre"
      >
        {data.rawYaml}
      </pre>
    </div>
  );
}
