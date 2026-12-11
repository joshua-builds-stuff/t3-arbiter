import * as Layer from "effect/Layer";

import { layer as cooldownLayer } from "./cooldown.ts";
import { RoutingService } from "./service.ts";
import { RoutingStore } from "./store.ts";
import { layer as routingConfigLayer } from "./watcher.ts";

export const RoutingCoreLayer = RoutingService.layer.pipe(
  Layer.provideMerge(Layer.mergeAll(routingConfigLayer, cooldownLayer, RoutingStore.layer)),
);
