import {
  AuthSettingsWriteScope,
  type EnvironmentId,
  type RoutingBehaviorConfig,
  type RoutingBehaviorUpdateRequest,
  type RoutingConfigResponse,
  type RoutingDefaultEffort,
} from "@t3tools/contracts";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { T, useGT, useLocale, useMessages } from "gt-react";
import { CircleAlertIcon, CircleCheckIcon, FileCogIcon, RotateCwIcon } from "lucide-react";
import { useId, useState } from "react";

import { usePrimarySettings } from "../../hooks/useSettings";
import { useEnvironmentScope } from "../../state/session";
import { resolveHour12 } from "../../timestampFormat";
import { Alert, AlertDescription, AlertTitle } from "../ui/alert";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Skeleton } from "../ui/skeleton";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";
import {
  refreshRoutingAliases,
  refreshRoutingConfig,
  refreshRoutingUsage,
  requestAutoconfigureRouting,
  requestReloadRoutingConfig,
  requestUpdateRoutingBehavior,
  useRoutingConfig,
} from "./routingClient";
import { formatRoutingTime } from "./routingFormat";
import { RoutingUsageMonitorCard } from "./RoutingUsageMonitorCard";

type ReloadStatus =
  | { readonly phase: "idle" }
  | { readonly phase: "reloading" }
  | { readonly phase: "done"; readonly ok: boolean; readonly message: string };

type BehaviorControlKey =
  | "fallbackOnRefusal"
  | "alwaysMaximizeAgents"
  | "defaultEffort"
  | "balanceUsage"
  | "balanceUsageDeltaPercent";

/**
 * The behavior a successful update returned, kept until the refreshed config arrives so the
 * switch does not flicker back to the value it had before the write.
 */
interface BehaviorOverride {
  readonly fromEpoch: string;
  readonly behavior: RoutingBehaviorConfig;
}

type AutoconfigureStatus =
  | { readonly phase: "idle" }
  | { readonly phase: "running" }
  | { readonly phase: "done"; readonly ok: boolean; readonly message: string };

function useErrorMessage() {
  const gt = useGT();
  const resolve = useMessages();
  return (error: unknown) =>
    (error instanceof Error ? thrownErrorMessage(error, resolve) : null) ??
    gt`Could not reach the routing service.`;
}

function refreshAfterRoutingWrite(
  environmentId: EnvironmentId,
  onChanged: (() => void) | undefined,
): void {
  refreshRoutingConfig(environmentId);
  refreshRoutingAliases(environmentId);
  refreshRoutingUsage(environmentId);
  onChanged?.();
}

function BehaviorToggleRow(props: {
  title: string;
  description: string;
  checked: boolean;
  disabled: boolean;
  busy: boolean;
  onCheckedChange: (checked: boolean) => void;
}) {
  const descriptionId = useId();
  return (
    <label className="flex items-start justify-between gap-4 border-b px-4 py-3 last:border-b-0">
      <span className="min-w-0 space-y-1">
        <span className="block text-sm font-medium">{props.title}</span>
        <span id={descriptionId} className="block text-xs leading-relaxed text-muted-foreground">
          {props.description}
        </span>
      </span>
      <Switch
        checked={props.checked}
        disabled={props.disabled}
        aria-busy={props.busy}
        aria-label={props.title}
        aria-describedby={descriptionId}
        onCheckedChange={(checked) => props.onCheckedChange(Boolean(checked))}
      />
    </label>
  );
}

function BehaviorEffortRow(props: {
  value: RoutingDefaultEffort;
  disabled: boolean;
  busy: boolean;
  onValueChange: (value: RoutingDefaultEffort) => void;
}) {
  const gt = useGT();
  const descriptionId = useId();
  const options: ReadonlyArray<{ readonly value: RoutingDefaultEffort; readonly label: string }> = [
    { value: "default", label: gt`Model default` },
    { value: "low", label: gt`Low` },
    { value: "medium", label: gt`Medium` },
    { value: "high", label: gt`High` },
    { value: "xhigh", label: gt`Extra high` },
    { value: "max", label: gt`Max` },
  ];
  const currentLabel =
    options.find((option) => option.value === props.value)?.label ?? gt`Model default`;

  return (
    <div className="flex items-start justify-between gap-4 border-b px-4 py-3 last:border-b-0">
      <div className="min-w-0 space-y-1">
        <span className="block text-sm font-medium">
          <T>Default effort for all agents</T>
        </span>
        <span id={descriptionId} className="block text-xs leading-relaxed text-muted-foreground">
          <T>
            Overrides reasoning effort for all agents and models. Models clamp to their closest
            supported level. Choose Model default to use each model&apos;s own effort.
          </T>
        </span>
      </div>
      <div className="w-36 shrink-0">
        <Select
          value={props.value}
          disabled={props.disabled}
          onValueChange={(nextValue) => {
            if (nextValue) props.onValueChange(nextValue as RoutingDefaultEffort);
          }}
        >
          <SelectTrigger
            size="compact"
            aria-busy={props.busy}
            aria-label={gt`Default effort for all agents`}
            aria-describedby={descriptionId}
          >
            <SelectValue>{currentLabel}</SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            {options.map((option) => (
              <SelectItem key={option.value} value={option.value}>
                {option.label}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      </div>
    </div>
  );
}

function BehaviorUsageDeltaRow(props: {
  value: number;
  enabled: boolean;
  disabled: boolean;
  busy: boolean;
  onValueCommit: (value: number) => void;
}) {
  const gt = useGT();
  const descriptionId = useId();
  const [draft, setDraft] = useState<string | null>(null);
  const displayValue = draft ?? String(props.value);

  const commit = () => {
    if (draft === null) return;
    const parsed = Number.parseInt(draft.trim(), 10);
    setDraft(null);
    if (!Number.isFinite(parsed)) return;
    const clamped = Math.min(50, Math.max(1, parsed));
    if (clamped !== props.value) {
      props.onValueCommit(clamped);
    }
  };

  return (
    <div className="flex items-start justify-between gap-4 border-b px-4 py-3 last:border-b-0">
      <div className="min-w-0 space-y-1">
        <span className="block text-sm font-medium">
          <T>Usage balance delta</T>
        </span>
        <span id={descriptionId} className="block text-xs leading-relaxed text-muted-foreground">
          <T>
            Minimum remaining-quota gap required before shifting to an eligible fallback model
            (1–50%). For example, with a 5% delta, if the primary has 80% left and a fallback has
            90% left, Arbiter routes to the fallback until they are within 5%.
          </T>
        </span>
      </div>
      <div className="flex w-28 shrink-0 items-center gap-1.5">
        <Input
          type="number"
          size="compact"
          font="mono"
          min={1}
          max={50}
          step={1}
          value={displayValue}
          disabled={props.disabled || !props.enabled}
          aria-busy={props.busy}
          aria-label={gt`Usage balance delta percentage`}
          aria-describedby={descriptionId}
          onChange={(event) => setDraft(event.currentTarget.value)}
          onBlur={commit}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.currentTarget.blur();
            } else if (event.key === "Escape") {
              setDraft(null);
            }
          }}
        />
        <span className="text-xs font-medium text-muted-foreground">%</span>
      </div>
    </div>
  );
}

/** Behavior settings stored in `routing.yaml`; each change writes through immediately. */
function RoutingBehaviorSection(props: {
  environmentId: EnvironmentId;
  data: RoutingConfigResponse;
  canWrite: boolean;
  onChanged: (() => void) | undefined;
}) {
  const gt = useGT();
  const errorMessage = useErrorMessage();
  const [pendingKey, setPendingKey] = useState<BehaviorControlKey | null>(null);
  const [override, setOverride] = useState<BehaviorOverride | null>(null);
  const behavior =
    override !== null && override.fromEpoch === props.data.configEpoch
      ? override.behavior
      : props.data.behavior;

  const update = async (key: BehaviorControlKey, patch: RoutingBehaviorUpdateRequest) => {
    if (!props.canWrite || pendingKey !== null) return;
    const environmentId = props.environmentId;
    const fromEpoch = props.data.configEpoch;
    setPendingKey(key);
    try {
      const result = await requestUpdateRoutingBehavior(environmentId, patch);
      if (result.ok) {
        setOverride({ fromEpoch, behavior: result.behavior });
        toastManager.add({ type: "success", title: gt`Routing behavior updated` });
      } else {
        toastManager.add({
          type: "error",
          title: gt`Routing behavior not updated`,
          description: result.error ?? gt`The routing config was not changed.`,
        });
      }
    } catch (error) {
      toastManager.add({
        type: "error",
        title: gt`Routing behavior not updated`,
        description: errorMessage(error),
      });
    }
    setPendingKey(null);
    refreshAfterRoutingWrite(environmentId, props.onChanged);
  };

  const disabled = !props.canWrite || pendingKey !== null;

  return (
    <section className="min-w-0 overflow-hidden rounded-xl border bg-card text-card-foreground">
      <header className="space-y-1 border-b px-4 py-3">
        <h3 className="text-sm font-semibold">
          <T>Routing behavior</T>
        </h3>
        <p className="text-xs leading-relaxed text-muted-foreground">
          {props.canWrite ? (
            <T>Changes are written to routing.yaml and apply to the next routed turn.</T>
          ) : (
            <T>Changing routing behavior needs settings access.</T>
          )}
        </p>
      </header>
      <BehaviorToggleRow
        title={gt`Fallback to another provider on refusal`}
        description={gt`When a model's safeguards refuse a request before any tools or edits run, Arbiter automatically retries on the next best model from a different provider.`}
        checked={behavior.fallbackOnRefusal}
        disabled={disabled}
        busy={pendingKey === "fallbackOnRefusal"}
        onCheckedChange={(checked) =>
          void update("fallbackOnRefusal", { fallbackOnRefusal: checked })
        }
      />
      <BehaviorToggleRow
        title={gt`Always deploy max agents`}
        description={gt`Arbiter appends a parallelism directive to routed turns, instructing the model to decompose the work and deploy as many non-overlapping parallel agents as practical.`}
        checked={behavior.alwaysMaximizeAgents}
        disabled={disabled}
        busy={pendingKey === "alwaysMaximizeAgents"}
        onCheckedChange={(checked) =>
          void update("alwaysMaximizeAgents", { alwaysMaximizeAgents: checked })
        }
      />
      <BehaviorToggleRow
        title={gt`Balance usage across models`}
        description={gt`Monitor live subscription quotas and shift auto-routed turns to an eligible fallback model when it has more remaining capacity than the primary model by at least the configured delta.`}
        checked={behavior.balanceUsage}
        disabled={disabled}
        busy={pendingKey === "balanceUsage"}
        onCheckedChange={(checked) => void update("balanceUsage", { balanceUsage: checked })}
      />
      <BehaviorUsageDeltaRow
        value={behavior.balanceUsageDeltaPercent}
        enabled={behavior.balanceUsage}
        disabled={disabled}
        busy={pendingKey === "balanceUsageDeltaPercent"}
        onValueCommit={(balanceUsageDeltaPercent) =>
          void update("balanceUsageDeltaPercent", { balanceUsageDeltaPercent })
        }
      />
      <BehaviorEffortRow
        value={behavior.defaultEffort}
        disabled={disabled}
        busy={pendingKey === "defaultEffort"}
        onValueChange={(defaultEffort) => void update("defaultEffort", { defaultEffort })}
      />
    </section>
  );
}

/** Regenerates `routing.yaml` from the live Artificial Analysis leaderboard. */
function RoutingAutoconfigureSection(props: {
  environmentId: EnvironmentId;
  canWrite: boolean;
  onChanged: (() => void) | undefined;
}) {
  const gt = useGT();
  const errorMessage = useErrorMessage();
  const promptId = useId();
  const [prompt, setPrompt] = useState("");
  const [status, setStatus] = useState<AutoconfigureStatus>({ phase: "idle" });
  const running = status.phase === "running";

  const run = async () => {
    if (!props.canWrite || running) return;
    const environmentId = props.environmentId;
    const trimmedPrompt = prompt.trim();
    setStatus({ phase: "running" });
    try {
      const result = await requestAutoconfigureRouting(
        environmentId,
        trimmedPrompt === "" ? {} : { prompt: trimmedPrompt },
      );
      if (result.ok) {
        const message =
          result.summary.trim() !== ""
            ? result.summary
            : gt`Matched ${{ count: result.matchedModelsCount }} models across ${{ providers: result.providersUsed.join(", ") }}.`;
        setStatus({ phase: "done", ok: true, message });
        toastManager.add({
          type: "success",
          title: gt`Routing auto-configured`,
          description: message,
        });
      } else {
        const message = result.error ?? gt`The routing config was not regenerated.`;
        setStatus({ phase: "done", ok: false, message });
        toastManager.add({
          type: "error",
          title: gt`Auto-configure failed`,
          description: message,
        });
      }
    } catch (error) {
      const message = errorMessage(error);
      setStatus({ phase: "done", ok: false, message });
      toastManager.add({ type: "error", title: gt`Auto-configure failed`, description: message });
    }
    refreshAfterRoutingWrite(environmentId, props.onChanged);
  };

  return (
    <section className="min-w-0 overflow-hidden rounded-xl border bg-card text-card-foreground">
      <header className="space-y-1 border-b px-4 py-3">
        <h3 className="text-sm font-semibold">
          <T>Auto-configure from Artificial Analysis</T>
        </h3>
        <p className="text-xs leading-relaxed text-muted-foreground">
          <T>
            Fetches the live Artificial Analysis leaderboard, matches its benchmarks against your
            enabled providers and models, and regenerates routing.yaml: policies, cross-provider
            fallbacks, aliases and pricing.
          </T>
        </p>
      </header>
      <div className="flex flex-col gap-3 px-4 py-3">
        <div className="flex flex-col gap-1.5">
          <label htmlFor={promptId} className="text-xs font-medium text-muted-foreground">
            <T>Preferences (optional)</T>
          </label>
          <Textarea
            id={promptId}
            size="sm"
            rows={2}
            value={prompt}
            disabled={!props.canWrite || running}
            placeholder={gt`Optional preferences, e.g. prioritize speed for coding, prefer Codex for debugging, keep costs low...`}
            onChange={(event) => setPrompt(event.target.value)}
          />
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-xs text-muted-foreground">
            {props.canWrite ? (
              <T>This replaces the current routing.yaml.</T>
            ) : (
              <T>Auto-configure needs settings access.</T>
            )}
          </span>
          <Button
            size="compact"
            disabled={!props.canWrite || running}
            aria-busy={running}
            onClick={() => void run()}
          >
            <FileCogIcon />
            {running ? <T>Auto-configuring...</T> : <T>Auto-Configure (Artificial Analysis)</T>}
          </Button>
        </div>
        {status.phase === "done" ? (
          <Alert variant={status.ok ? "success" : "error"}>
            {status.ok ? <CircleCheckIcon /> : <CircleAlertIcon />}
            <AlertTitle>
              {status.ok ? <T>routing.yaml regenerated</T> : <T>Auto-configure failed</T>}
            </AlertTitle>
            <AlertDescription>
              <span role="status" className="whitespace-pre-wrap break-words">
                {status.message}
              </span>
            </AlertDescription>
          </Alert>
        ) : null}
      </div>
    </section>
  );
}

/**
 * The live `routing.yaml` with behavior switches, Artificial Analysis auto-configure, and a
 * reload that re-reads the file from disk.
 */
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
      {props.environmentId !== null ? (
        <>
          <RoutingBehaviorSection
            environmentId={props.environmentId}
            data={data}
            canWrite={canReload}
            onChanged={props.onReloaded}
          />
          <RoutingUsageMonitorCard environmentId={props.environmentId} />
          <RoutingAutoconfigureSection
            environmentId={props.environmentId}
            canWrite={canReload}
            onChanged={props.onReloaded}
          />
        </>
      ) : null}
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
