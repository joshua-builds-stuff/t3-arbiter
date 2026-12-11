import { useAtomValue } from "@effect/atom-react";
import {
  AuthDiagnosticsReadScope,
  AuthOrchestrationReadScope,
  type EnvironmentId,
  type RoutingAliasesResponse,
  type RoutingAutoconfigureRequest,
  type RoutingAutoconfigureResponse,
  type RoutingBehaviorUpdateRequest,
  type RoutingBehaviorUpdateResponse,
  type RoutingConfigResponse,
  type RoutingOverviewResponse,
  type RoutingReloadResponse,
  type RoutingUsageResponse,
  type RoutingWindow,
  type ThreadId,
  type ThreadRoutingResponse,
} from "@t3tools/contracts";
import { EnvironmentRegistry } from "@t3tools/client-runtime/connection";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { executeConnectedEnvironmentHttpRequest } from "@t3tools/client-runtime/state/environmentHttpAuth";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import type { HttpClient } from "effect/http";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { useMessages } from "gt-react";

import { connectionAtomRuntime } from "../../connection/runtime";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { useEnvironmentScope } from "../../state/session";

/**
 * Environment-scoped access to the Arbiter routing endpoints (`/api/routing/*`). Every request
 * goes through the environment's own authenticated connection (bearer, cookie or relay DPoP), so
 * the dashboard and picker work against whichever environment owns the thread.
 */

const ROUTING_REQUEST_TIMEOUT_MS = 15_000;
/** Auto-configure fetches the live Artificial Analysis leaderboard and may refine preferences. */
const ROUTING_AUTOCONFIGURE_TIMEOUT_MS = 60_000;

type RoutingRequestInput<A, E, R> = Omit<
  Parameters<typeof executeConnectedEnvironmentHttpRequest<"routing", A, E, R>>[0],
  "group" | "timeoutMs"
>;

const routingRequest = <A, E, R>(
  environmentId: EnvironmentId,
  input: RoutingRequestInput<A, E, R>,
  timeoutMs: number = ROUTING_REQUEST_TIMEOUT_MS,
) =>
  Effect.flatMap(EnvironmentRegistry.EnvironmentRegistry, (registry) =>
    registry.run(
      environmentId,
      executeConnectedEnvironmentHttpRequest({
        ...input,
        group: "routing",
        timeoutMs,
      }),
    ),
  );

const getRoutingAliases = (environmentId: EnvironmentId) =>
  routingRequest(environmentId, {
    method: "GET",
    url: (urls) => urls.getAliases(),
    request: ({ client, headers }) => client.getAliases({ headers }),
  });

const getThreadRouting = (environmentId: EnvironmentId, threadId: ThreadId) =>
  routingRequest(environmentId, {
    method: "GET",
    url: (urls) => urls.getThreadRouting({ params: { threadId } }),
    request: ({ client, headers }) => client.getThreadRouting({ headers, params: { threadId } }),
  });

const getRoutingOverview = (environmentId: EnvironmentId, window: RoutingWindow) =>
  routingRequest(environmentId, {
    method: "GET",
    url: (urls) => urls.getOverview({ query: { window } }),
    request: ({ client, headers }) => client.getOverview({ headers, query: { window } }),
  });

const getRoutingConfig = (environmentId: EnvironmentId) =>
  routingRequest(environmentId, {
    method: "GET",
    url: (urls) => urls.getConfig(),
    request: ({ client, headers }) => client.getConfig({ headers }),
  });

const getRoutingUsage = (environmentId: EnvironmentId) =>
  routingRequest(environmentId, {
    method: "GET",
    url: (urls) => urls.getUsage(),
    request: ({ client, headers }) => client.getUsage({ headers }),
  });

const refreshRoutingUsageRequest = (environmentId: EnvironmentId) =>
  routingRequest(
    environmentId,
    {
      method: "POST",
      url: (urls) => urls.refreshUsage(),
      request: ({ client, headers }) => client.refreshUsage({ headers }),
    },
    30_000,
  );

const reloadRoutingConfig = (environmentId: EnvironmentId) =>
  routingRequest(environmentId, {
    method: "POST",
    url: (urls) => urls.reloadConfig(),
    request: ({ client, headers }) => client.reloadConfig({ headers }),
  });

const updateRoutingBehavior = (
  environmentId: EnvironmentId,
  payload: RoutingBehaviorUpdateRequest,
) =>
  routingRequest(environmentId, {
    method: "POST",
    url: (urls) => urls.updateBehavior(),
    request: ({ client, headers }) => client.updateBehavior({ headers, payload }),
  });

const autoconfigureRouting = (environmentId: EnvironmentId, payload: RoutingAutoconfigureRequest) =>
  routingRequest(
    environmentId,
    {
      method: "POST",
      url: (urls) => urls.autoconfigureConfig(),
      request: ({ client, headers }) => client.autoconfigureConfig({ headers, payload }),
    },
    ROUTING_AUTOCONFIGURE_TIMEOUT_MS,
  );

/** Runs a one-off routing request (such as a reload) inside the connection runtime. */
function runRoutingRequest<A, E>(
  effect: Effect.Effect<A, E, EnvironmentRegistry.EnvironmentRegistry | HttpClient.HttpClient>,
): Promise<A> {
  return Effect.runPromise(
    AtomRegistry.getResult(appAtomRegistry, connectionAtomRuntime).pipe(
      Effect.flatMap((context) => Effect.provide(effect, context)),
    ),
  );
}

export function requestReloadRoutingConfig(
  environmentId: EnvironmentId,
): Promise<RoutingReloadResponse> {
  return runRoutingRequest(reloadRoutingConfig(environmentId));
}

export function requestUpdateRoutingBehavior(
  environmentId: EnvironmentId,
  payload: RoutingBehaviorUpdateRequest,
): Promise<RoutingBehaviorUpdateResponse> {
  return runRoutingRequest(updateRoutingBehavior(environmentId, payload));
}

export function requestAutoconfigureRouting(
  environmentId: EnvironmentId,
  payload: RoutingAutoconfigureRequest,
): Promise<RoutingAutoconfigureResponse> {
  return runRoutingRequest(autoconfigureRouting(environmentId, payload));
}

export function requestRefreshRoutingUsage(
  environmentId: EnvironmentId,
): Promise<RoutingUsageResponse> {
  return runRoutingRequest(refreshRoutingUsageRequest(environmentId));
}

const ROUTING_ATOM_IDLE_TTL_MS = 5 * 60_000;
const KEY_SEPARATOR = "\u0000";

const routingAliasesAtom = Atom.family((environmentId: EnvironmentId) =>
  connectionAtomRuntime
    .atom(getRoutingAliases(environmentId))
    .pipe(
      Atom.swr({ staleTime: 60_000, revalidateOnMount: true }),
      Atom.setIdleTTL(ROUTING_ATOM_IDLE_TTL_MS),
      Atom.withLabel(`routing-aliases:${environmentId}`),
    ),
);

const threadRoutingAtom = Atom.family((key: string) => {
  const [environmentId, threadId] = key.split(KEY_SEPARATOR) as [EnvironmentId, ThreadId];
  return connectionAtomRuntime
    .atom(getThreadRouting(environmentId, threadId))
    .pipe(
      Atom.setIdleTTL(ROUTING_ATOM_IDLE_TTL_MS),
      Atom.withLabel(`routing-thread:${environmentId}:${threadId}`),
    );
});

const routingOverviewAtom = Atom.family((key: string) => {
  const [environmentId, window] = key.split(KEY_SEPARATOR) as [EnvironmentId, RoutingWindow];
  return connectionAtomRuntime
    .atom(getRoutingOverview(environmentId, window))
    .pipe(
      Atom.swr({ staleTime: 30_000, revalidateOnMount: true }),
      Atom.setIdleTTL(ROUTING_ATOM_IDLE_TTL_MS),
      Atom.withLabel(`routing-overview:${environmentId}:${window}`),
    );
});

const routingConfigAtom = Atom.family((environmentId: EnvironmentId) =>
  connectionAtomRuntime
    .atom(getRoutingConfig(environmentId))
    .pipe(
      Atom.swr({ staleTime: 30_000, revalidateOnMount: true }),
      Atom.setIdleTTL(ROUTING_ATOM_IDLE_TTL_MS),
      Atom.withLabel(`routing-config:${environmentId}`),
    ),
);

const routingUsageAtom = Atom.family((environmentId: EnvironmentId) =>
  connectionAtomRuntime
    .atom(getRoutingUsage(environmentId))
    .pipe(
      Atom.swr({ staleTime: 30_000, revalidateOnMount: true }),
      Atom.setIdleTTL(ROUTING_ATOM_IDLE_TTL_MS),
      Atom.withLabel(`routing-usage:${environmentId}`),
    ),
);

const EMPTY_ALIASES_ATOM = Atom.make(AsyncResult.success<RoutingAliasesResponse | null>(null)).pipe(
  Atom.keepAlive,
  Atom.withLabel("routing-aliases:none"),
);
const EMPTY_THREAD_ROUTING_ATOM = Atom.make(
  AsyncResult.success<ThreadRoutingResponse | null>(null),
).pipe(Atom.keepAlive, Atom.withLabel("routing-thread:none"));
const EMPTY_OVERVIEW_ATOM = Atom.make(
  AsyncResult.success<RoutingOverviewResponse | null>(null),
).pipe(Atom.keepAlive, Atom.withLabel("routing-overview:none"));
const EMPTY_CONFIG_ATOM = Atom.make(AsyncResult.success<RoutingConfigResponse | null>(null)).pipe(
  Atom.keepAlive,
  Atom.withLabel("routing-config:none"),
);
const EMPTY_USAGE_ATOM = Atom.make(AsyncResult.success<RoutingUsageResponse | null>(null)).pipe(
  Atom.keepAlive,
  Atom.withLabel("routing-usage:none"),
);

function threadRoutingKey(environmentId: EnvironmentId, threadId: ThreadId): string {
  return `${environmentId}${KEY_SEPARATOR}${threadId}`;
}

function overviewKey(environmentId: EnvironmentId, window: RoutingWindow): string {
  return `${environmentId}${KEY_SEPARATOR}${window}`;
}

export interface RoutingQueryState<A> {
  readonly data: A | null;
  /** Translated failure text; null while loading or after success. */
  readonly error: string | null;
  readonly isPending: boolean;
}

function useRoutingQuery<A>(
  atom: Atom.Atom<AsyncResult.AsyncResult<A | null, unknown>>,
  fallbackError: string,
): RoutingQueryState<A> {
  const resolve = useMessages();
  const result = useAtomValue(atom);
  let error: string | null = null;
  if (result._tag === "Failure") {
    const cause = Cause.squash(result.cause);
    error = (cause instanceof Error ? thrownErrorMessage(cause, resolve) : null) ?? fallbackError;
  }
  return {
    data: result._tag === "Failure" ? null : AsyncResult.getOrElse(result, () => null),
    error,
    isPending: result.waiting,
  };
}

/** Configured Arbiter aliases for the composer picker; null when routing is unreachable. */
export function useRoutingAliases(
  environmentId: EnvironmentId | null,
  enabled: boolean,
): RoutingAliasesResponse | null {
  const canRead = useEnvironmentScope(environmentId, AuthOrchestrationReadScope);
  const atom: Atom.Atom<AsyncResult.AsyncResult<RoutingAliasesResponse | null, unknown>> =
    enabled && canRead && environmentId !== null
      ? routingAliasesAtom(environmentId)
      : EMPTY_ALIASES_ATOM;
  const result = useAtomValue(atom);
  // A server without Arbiter routing answers 404; the picker then simply has no Arbiter section.
  return result._tag === "Failure" ? null : AsyncResult.getOrElse(result, () => null);
}

export function useThreadRouting(
  environmentId: EnvironmentId | null,
  threadId: ThreadId | null,
): ThreadRoutingResponse | null {
  const canRead = useEnvironmentScope(environmentId, AuthOrchestrationReadScope);
  const atom: Atom.Atom<AsyncResult.AsyncResult<ThreadRoutingResponse | null, unknown>> =
    canRead && environmentId !== null && threadId !== null
      ? threadRoutingAtom(threadRoutingKey(environmentId, threadId))
      : EMPTY_THREAD_ROUTING_ATOM;
  const result = useAtomValue(atom);
  return result._tag === "Failure" ? null : AsyncResult.getOrElse(result, () => null);
}

export function refreshThreadRouting(environmentId: EnvironmentId, threadId: ThreadId): void {
  appAtomRegistry.refresh(threadRoutingAtom(threadRoutingKey(environmentId, threadId)));
}

export function useRoutingOverview(
  environmentId: EnvironmentId | null,
  window: RoutingWindow,
  fallbackError: string,
): RoutingQueryState<RoutingOverviewResponse> & { readonly canRead: boolean } {
  const canRead = useEnvironmentScope(environmentId, AuthDiagnosticsReadScope);
  const state = useRoutingQuery<RoutingOverviewResponse>(
    canRead && environmentId !== null
      ? routingOverviewAtom(overviewKey(environmentId, window))
      : EMPTY_OVERVIEW_ATOM,
    fallbackError,
  );
  return { ...state, canRead };
}

export function refreshRoutingOverview(environmentId: EnvironmentId, window: RoutingWindow): void {
  appAtomRegistry.refresh(routingOverviewAtom(overviewKey(environmentId, window)));
}

export function useRoutingConfig(
  environmentId: EnvironmentId | null,
  fallbackError: string,
): RoutingQueryState<RoutingConfigResponse> & { readonly canRead: boolean } {
  const canRead = useEnvironmentScope(environmentId, AuthDiagnosticsReadScope);
  const state = useRoutingQuery<RoutingConfigResponse>(
    canRead && environmentId !== null ? routingConfigAtom(environmentId) : EMPTY_CONFIG_ATOM,
    fallbackError,
  );
  return { ...state, canRead };
}

export function refreshRoutingConfig(environmentId: EnvironmentId): void {
  appAtomRegistry.refresh(routingConfigAtom(environmentId));
}

export function useRoutingUsage(
  environmentId: EnvironmentId | null,
  fallbackError: string,
): RoutingQueryState<RoutingUsageResponse> & { readonly canRead: boolean } {
  const canRead = useEnvironmentScope(environmentId, AuthDiagnosticsReadScope);
  const state = useRoutingQuery<RoutingUsageResponse>(
    canRead && environmentId !== null ? routingUsageAtom(environmentId) : EMPTY_USAGE_ATOM,
    fallbackError,
  );
  return { ...state, canRead };
}

export function refreshRoutingUsage(environmentId: EnvironmentId): void {
  appAtomRegistry.refresh(routingUsageAtom(environmentId));
}

/** After a reload the aliases (and so the picker) may have changed. */
export function refreshRoutingAliases(environmentId: EnvironmentId): void {
  appAtomRegistry.refresh(routingAliasesAtom(environmentId));
}
