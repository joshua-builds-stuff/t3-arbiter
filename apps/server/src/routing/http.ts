import {
  AuthDiagnosticsReadScope,
  AuthOrchestrationReadScope,
  AuthSettingsWriteScope,
  EnvironmentHttpApi,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import {
  failEnvironmentInternal,
  failEnvironmentNotFound,
  requireEnvironmentScope,
} from "../auth/http.ts";
import { EventSinkV2 } from "../orchestration-v2/EventSink.ts";
import { ProjectionStoreV2 } from "../orchestration-v2/ProjectionStore.ts";
import { RoutingService } from "./service.ts";

export const layer = HttpApiBuilder.group(
  EnvironmentHttpApi,
  "routing",
  Effect.fnUntraced(function* (handlers) {
    const routing = yield* RoutingService;
    const eventSink = yield* EventSinkV2;
    const projections = yield* ProjectionStoreV2;
    const internalError = (cause: unknown) => failEnvironmentInternal("internal_error", cause);

    return handlers
      .handle("getAliases", () =>
        requireEnvironmentScope(AuthOrchestrationReadScope).pipe(
          Effect.andThen(routing.listAliases()),
        ),
      )
      .handle("getThreadRouting", ({ params: { threadId } }) =>
        Effect.gen(function* () {
          yield* requireEnvironmentScope(AuthOrchestrationReadScope);
          const thread = yield* projections
            .getThreadShell(threadId)
            .pipe(Effect.catch(internalError));
          if (thread === null || thread.deletedAt !== null) {
            return yield* failEnvironmentNotFound("thread_not_found");
          }
          return yield* routing
            .getThreadRouting(threadId, eventSink)
            .pipe(Effect.catch(internalError));
        }),
      )
      .handle("getOverview", ({ query }) =>
        requireEnvironmentScope(AuthDiagnosticsReadScope).pipe(
          Effect.andThen(
            routing.getOverview(query.window ?? "24h").pipe(Effect.catch(internalError)),
          ),
        ),
      )
      .handle("getConfig", () =>
        requireEnvironmentScope(AuthDiagnosticsReadScope).pipe(
          Effect.andThen(routing.getConfigSnapshot()),
        ),
      )
      .handle("updateBehavior", ({ payload }) =>
        requireEnvironmentScope(AuthSettingsWriteScope).pipe(
          Effect.andThen(routing.updateBehavior(payload)),
        ),
      )
      .handle("autoconfigureConfig", ({ payload }) =>
        requireEnvironmentScope(AuthSettingsWriteScope).pipe(
          Effect.andThen(routing.autoconfigureConfig(payload)),
        ),
      )
      .handle("reloadConfig", () =>
        requireEnvironmentScope(AuthSettingsWriteScope).pipe(
          Effect.andThen(routing.reloadConfig()),
        ),
      )
      .handle("getUsage", () =>
        requireEnvironmentScope(AuthDiagnosticsReadScope).pipe(Effect.andThen(routing.getUsage())),
      )
      .handle("refreshUsage", () =>
        requireEnvironmentScope(AuthDiagnosticsReadScope).pipe(
          Effect.andThen(routing.refreshUsage()),
        ),
      );
  }),
);
