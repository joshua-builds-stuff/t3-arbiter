import { createFileRoute } from "@tanstack/react-router";

import { RoutingOverviewPage } from "../components/routing/RoutingOverviewPage";

export const Route = createFileRoute("/_chat/routing")({
  component: RoutingOverviewPage,
});
