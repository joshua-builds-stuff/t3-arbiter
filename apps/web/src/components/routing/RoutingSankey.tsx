import type { EnvironmentId, RoutingFlowEdge } from "@t3tools/contracts";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { formatCount, formatPercent, formatTokens, formatUsd } from "@t3tools/shared/usageFormat";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT, useLocale } from "gt-react";
import { XIcon } from "lucide-react";
import { useState } from "react";

import { usePrimarySettings } from "../../hooks/useSettings";
import { buildThreadRouteParams } from "../../threadRoutes";
import { resolveHour12 } from "../../timestampFormat";
import { Button } from "../ui/button";
import {
  buildSankeyLayout,
  filterEdgesForNode,
  type SankeyFamilyId,
  type SankeyLink,
  type SankeyNode,
} from "./sankeyLayout";
import { formatRoutingTarget, formatRoutingTime } from "./routingFormat";

type Translate = ReturnType<typeof useGT>;

function nodeLabel(node: SankeyNode, gt: Translate): string {
  if (node.isRemainder) return gt({ context: "routes folded together beyond the busiest" })`other`;
  if (node.isLiteralAlias) {
    return gt({
      context: "requests that named a model directly instead of an alias",
    })`(literal model)`;
  }
  return node.label;
}

function familyLabel(id: SankeyFamilyId, gt: Translate): string {
  switch (id) {
    case "anthropic":
      return "Anthropic";
    case "openai":
      return "OpenAI";
    case "xai":
      return "xAI";
    case "google":
      // oxlint-disable-next-line t3code/no-untranslated-copy -- company name, not translated
      return "Google";
    case "other":
      return gt({ context: "models from any other provider" })`Other`;
  }
}

function edgeAliasLabel(edge: RoutingFlowEdge, gt: Translate): string {
  if (edge.isRemainder) return gt({ context: "routes folded together beyond the busiest" })`other`;
  if (edge.requestedAlias === "") {
    return gt({
      context: "requests that named a model directly instead of an alias",
    })`(literal model)`;
  }
  return edge.requestedAlias;
}

function edgeTargetLabel(edge: RoutingFlowEdge, gt: Translate): string {
  return edge.isRemainder
    ? gt({ context: "routes folded together beyond the busiest" })`other`
    : formatRoutingTarget(edge.resolvedProvider, edge.resolvedModel);
}

/**
 * Requested alias (left) to resolved model (right), one ribbon per route, sized by requests.
 * Hovering a node or ribbon highlights its routes; clicking a node opens its route breakdown.
 */
export function RoutingSankey(props: {
  environmentId: EnvironmentId;
  edges: ReadonlyArray<RoutingFlowEdge>;
}) {
  const gt = useGT();
  const locale = useLocale();
  const [hoveredNodeId, setHoveredNodeId] = useState<string | null>(null);
  const [hoveredLinkId, setHoveredLinkId] = useState<string | null>(null);
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const layout = buildSankeyLayout(props.edges);

  if (layout.empty) {
    return (
      <p className="rounded-lg border px-4 py-8 text-center text-sm text-muted-foreground">
        <T>No routed requests in this window.</T>
      </p>
    );
  }

  const allNodes = [...layout.leftNodes, ...layout.rightNodes];
  const selectedNode = allNodes.find((node) => node.id === selectedNodeId) ?? null;
  const focusNodeId = hoveredNodeId ?? selectedNode?.id ?? null;
  const hoveredLink = layout.links.find((link) => link.id === hoveredLinkId) ?? null;
  const linkIsActive = (link: SankeyLink) =>
    hoveredLink !== null
      ? link.id === hoveredLink.id
      : focusNodeId === null || link.fromId === focusNodeId || link.toId === focusNodeId;
  const nodeIsActive = (node: SankeyNode) =>
    hoveredLink !== null
      ? node.id === hoveredLink.fromId || node.id === hoveredLink.toId
      : focusNodeId === null ||
        node.id === focusNodeId ||
        layout.links.some(
          (link) =>
            (link.fromId === focusNodeId && link.toId === node.id) ||
            (link.toId === focusNodeId && link.fromId === node.id),
        );
  const nodeSubLabel = (node: SankeyNode) =>
    gt`${{ requests: formatCount(node.requests, locale) }} req · ${{ cost: formatUsd(node.actualCostUsd, locale) }}`;
  const hoverReadout = hoveredLink
    ? gt`${{ alias: edgeAliasLabel(hoveredLink.edge, gt) }} to ${{ target: edgeTargetLabel(hoveredLink.edge, gt) }}: ${{ requests: formatCount(hoveredLink.requests, locale) }} requests, ${{ cost: formatUsd(hoveredLink.edge.actualCostUsd, locale) }}`
    : null;
  const toggleNode = (nodeId: string) =>
    setSelectedNodeId((current) => (current === nodeId ? null : nodeId));

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
        <ul aria-label={gt`Model families`} className="flex flex-wrap items-center gap-x-3 gap-y-1">
          {layout.families.map((family) => (
            <li key={family.id} className="flex items-center gap-1.5 text-xs text-muted-foreground">
              <svg aria-hidden viewBox="0 0 10 10" className="size-2.5 shrink-0">
                <rect width="10" height="10" rx="2" fill={family.color} />
              </svg>
              {familyLabel(family.id, gt)}
            </li>
          ))}
        </ul>
        <p aria-live="polite" className="min-h-4 truncate text-xs text-muted-foreground">
          {hoverReadout ?? gt`Select an alias or model to see its routes.`}
        </p>
      </div>
      <div className="overflow-x-auto">
        <svg
          role="img"
          aria-label={gt`Routing flow from requested alias to resolved model`}
          viewBox={`-4 -4 ${layout.width + 8} ${layout.height + 8}`}
          className="block h-auto w-full min-w-160 select-none"
          onPointerLeave={() => {
            setHoveredNodeId(null);
            setHoveredLinkId(null);
          }}
        >
          <defs>
            {layout.gradients.map((gradient) => (
              <linearGradient key={gradient.id} id={gradient.id} x1="0" x2="1" y1="0" y2="0">
                <stop offset="0%" stopColor={gradient.fromColor} />
                <stop offset="100%" stopColor={gradient.toColor} />
              </linearGradient>
            ))}
          </defs>
          <g>
            {layout.links.map((link) => (
              <path
                key={link.id}
                d={link.path}
                fill={link.fill}
                opacity={linkIsActive(link) ? link.opacity + 0.2 : 0.08}
                className="cursor-pointer transition-opacity"
                onPointerEnter={() => setHoveredLinkId(link.id)}
                onPointerLeave={() => setHoveredLinkId(null)}
                onClick={() => toggleNode(link.fromId)}
              />
            ))}
          </g>
          {allNodes.map((node) => {
            const active = nodeIsActive(node);
            const selected = node.id === selectedNodeId;
            const label = nodeLabel(node, gt);
            return (
              <g
                key={node.id}
                role="button"
                tabIndex={0}
                aria-pressed={selected}
                aria-label={gt`${{ name: label }}: ${{ requests: formatCount(node.requests, locale) }} requests. Show routes.`}
                className="cursor-pointer outline-none focus-visible:[&>rect:first-child]:stroke-ring"
                opacity={active ? 1 : 0.35}
                onPointerEnter={() => {
                  setHoveredLinkId(null);
                  setHoveredNodeId(node.id);
                }}
                onPointerLeave={() => setHoveredNodeId(null)}
                onClick={() => toggleNode(node.id)}
                onKeyDown={(event) => {
                  if (event.key !== "Enter" && event.key !== " ") return;
                  event.preventDefault();
                  toggleNode(node.id);
                }}
              >
                <rect
                  x={node.hitX}
                  y={node.y}
                  width={node.hitWidth}
                  height={node.height}
                  fill="transparent"
                  strokeWidth={2}
                />
                <rect
                  x={node.x}
                  y={node.y}
                  width={node.width}
                  height={node.height}
                  rx={2}
                  fill={node.color}
                  className={selected ? "stroke-foreground" : undefined}
                  strokeWidth={selected ? 2 : 0}
                />
                {node.showLabel ? (
                  <text
                    x={node.labelX}
                    y={node.textY}
                    textAnchor={node.labelAnchor}
                    fontSize={12}
                    fontWeight={selected ? 600 : 500}
                    className="fill-foreground"
                  >
                    {label}
                  </text>
                ) : null}
                {node.showSub ? (
                  <text
                    x={node.labelX}
                    y={node.subY}
                    textAnchor={node.labelAnchor}
                    fontSize={11}
                    className="fill-muted-foreground"
                  >
                    {nodeSubLabel(node)}
                  </text>
                ) : null}
              </g>
            );
          })}
        </svg>
      </div>
      {selectedNode ? (
        <RouteBreakdown
          environmentId={props.environmentId}
          title={
            selectedNode.side === "alias"
              ? gt`Routes requested as ${{ alias: nodeLabel(selectedNode, gt) }}`
              : gt`Routes resolved to ${{ model: nodeLabel(selectedNode, gt) }}`
          }
          edges={filterEdgesForNode(props.edges, selectedNode.id)}
          onClose={() => setSelectedNodeId(null)}
        />
      ) : null}
    </div>
  );
}

function RouteBreakdown(props: {
  environmentId: EnvironmentId;
  title: string;
  edges: ReadonlyArray<RoutingFlowEdge>;
  onClose: () => void;
}) {
  const gt = useGT();
  const locale = useLocale();
  const navigate = useNavigate();
  const hour12 = usePrimarySettings((settings) => resolveHour12(settings.timestampFormat));
  const edges = [...props.edges].sort((a, b) => b.requests - a.requests);
  const recentThreads = edges
    .flatMap((edge) =>
      edge.recentThreads.map((thread) => ({ ...thread, route: edgeTargetLabel(edge, gt) })),
    )
    .sort((a, b) => b.ts - a.ts);
  const seenThreadIds = new Set<string>();
  const uniqueThreads = recentThreads.filter((thread) => {
    if (seenThreadIds.has(thread.threadId)) return false;
    seenThreadIds.add(thread.threadId);
    return true;
  });

  return (
    <section aria-label={props.title} className="flex flex-col gap-3 rounded-lg border p-3">
      <div className="flex items-center justify-between gap-2">
        <h3 className="min-w-0 truncate text-sm font-medium">{props.title}</h3>
        <Button
          size="icon-xs"
          variant="ghost"
          aria-label={gt`Close route breakdown`}
          onClick={props.onClose}
        >
          <XIcon />
        </Button>
      </div>
      <div className="overflow-x-auto">
        <table className="w-full min-w-140 text-xs tabular-nums">
          <thead>
            <tr className="border-b text-left text-muted-foreground">
              <th scope="col" className="py-1.5 pe-3 font-medium">
                <T>Alias</T>
              </th>
              <th scope="col" className="py-1.5 pe-3 font-medium">
                <T>Model</T>
              </th>
              <th scope="col" className="py-1.5 pe-3 text-right font-medium">
                <T>Requests</T>
              </th>
              <th scope="col" className="py-1.5 pe-3 text-right font-medium">
                <T>Threads</T>
              </th>
              <th scope="col" className="py-1.5 pe-3 text-right font-medium">
                <T>Tokens</T>
              </th>
              <th scope="col" className="py-1.5 pe-3 text-right font-medium">
                <T>Cost</T>
              </th>
              <th scope="col" className="py-1.5 pe-3 text-right font-medium">
                <T>Cache hit</T>
              </th>
              <th scope="col" className="py-1.5 text-right font-medium">
                <T>Errors</T>
              </th>
            </tr>
          </thead>
          <tbody>
            {edges.map((edge) => (
              <tr
                key={`${edge.requestedAlias}->${edge.resolvedProvider}/${edge.resolvedModel}`}
                className="border-b last:border-b-0"
              >
                <td className="py-1.5 pe-3">{edgeAliasLabel(edge, gt)}</td>
                <td className="max-w-64 truncate py-1.5 pe-3">{edgeTargetLabel(edge, gt)}</td>
                <td className="py-1.5 pe-3 text-right">{formatCount(edge.requests, locale)}</td>
                <td className="py-1.5 pe-3 text-right">{formatCount(edge.sessions, locale)}</td>
                <td className="py-1.5 pe-3 text-right">{formatTokens(edge.tokens, locale)}</td>
                <td className="py-1.5 pe-3 text-right">
                  {formatUsd(edge.actualCostUsd, locale)}
                  <span className="block text-muted-foreground">
                    {gt`${{ virtual: formatUsd(edge.virtualCostUsd, locale) }} list`}
                  </span>
                </td>
                <td className="py-1.5 pe-3 text-right">
                  {edge.cacheHitRate === null ? "-" : formatPercent(edge.cacheHitRate, 1, locale)}
                </td>
                <td className="py-1.5 text-right">{formatPercent(edge.errorRate, 1, locale)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {uniqueThreads.length > 0 ? (
        <div className="flex flex-col gap-1">
          <h4 className="text-xs font-medium text-muted-foreground">
            <T>Recent threads</T>
          </h4>
          <ul className="flex flex-col">
            {uniqueThreads.map((thread) => (
              <li key={thread.threadId}>
                <button
                  type="button"
                  className="flex w-full min-w-0 items-center gap-2 rounded-md px-2 py-1 text-left text-xs hover:bg-accent focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                  onClick={() => {
                    void navigate({
                      to: "/$environmentId/$threadId",
                      params: buildThreadRouteParams(
                        scopeThreadRef(props.environmentId, thread.threadId),
                      ),
                    });
                  }}
                >
                  <span className="shrink-0 text-muted-foreground tabular-nums">
                    {formatRoutingTime(thread.ts, hour12, locale)}
                  </span>
                  <span className="shrink-0 font-medium">{thread.route}</span>
                  <span className="min-w-0 flex-1 truncate text-muted-foreground">
                    {thread.rationale}
                  </span>
                  <span className="shrink-0 text-muted-foreground">{thread.status}</span>
                </button>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </section>
  );
}
