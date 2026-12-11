import * as Layer from "effect/Layer";

import { layer as cooldownLayer } from "./cooldown.ts";
import * as RoutingHttp from "./http.ts";
import { RoutingService } from "./service.ts";
import { RoutingStore } from "./store.ts";
import { TelemetryReactorLayer } from "./telemetryReactor.ts";
import { layer as routingConfigLayer } from "./watcher.ts";

export const RoutingRuntimeLayer = TelemetryReactorLayer.pipe(
  Layer.provideMerge(RoutingService.layer),
  Layer.provide(Layer.mergeAll(routingConfigLayer, cooldownLayer, RoutingStore.layer)),
);

export const RoutingLayer = RoutingHttp.layer.pipe(Layer.provide(RoutingRuntimeLayer));
