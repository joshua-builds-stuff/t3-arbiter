import type { RoutingFlowEdge } from "@t3tools/contracts";

/**
 * Pure Sankey layout for the Arbiter routing overview, ported from `cnf/arbiter`'s
 * `sankey.go`, `sankeypath.go` and `modelfamily.go`. No React, no DOM, no dependencies:
 * the component only renders the geometry computed here.
 */

export const SANKEY_VIEW_BOX_WIDTH = 1060;
export const SANKEY_MIN_HEIGHT = 180;
export const SANKEY_MAX_HEIGHT = 420;
const SANKEY_BAR_WIDTH = 18;
/** x of the alias column's ribbon edge (the bars sit immediately to its left). */
export const SANKEY_LEFT_X = 190;
/** x of the model column's ribbon edge (the bars sit immediately to its right). */
export const SANKEY_RIGHT_X = 870;
const SANKEY_NODE_GAP = 7;
/** Smallest height a node or ribbon renders at, so tiny routes never vanish. */
export const SANKEY_MIN_BAND_HEIGHT = 2;
/** Band height at which a node's name becomes drawable. */
export const SANKEY_LABEL_MIN_BAND = 13;
/** Band height at which a node's name and detail line both become drawable. */
const SANKEY_SUB_LABEL_MIN_BAND = 26;

const LABEL_GUTTER = 6;
const HIT_LABEL_WIDTH = 190;

/** Id of the right-column remainder node ("other" bucket). */
export const SANKEY_OTHER_NODE_ID = "__other__";
/** Id of the left-column remainder node. */
export const SANKEY_OTHER_ALIAS_NODE_ID = "alias:__other__";

const SANKEY_ALIAS_COLOR = "#4a5568";
export const SANKEY_REMAINDER_COLOR = "#64748b";

export type SankeyFamilyId = "anthropic" | "openai" | "xai" | "google" | "other";

export interface SankeyFamily {
  readonly id: SankeyFamilyId;
  readonly color: string;
}

const FAMILY_ANTHROPIC: SankeyFamily = { id: "anthropic", color: "#d97757" };
const FAMILY_OPENAI: SankeyFamily = { id: "openai", color: "#10a37f" };
const FAMILY_XAI: SankeyFamily = { id: "xai", color: "#8b5cf6" };
const FAMILY_GOOGLE: SankeyFamily = { id: "google", color: "#3b82f6" };
const FAMILY_OTHER: SankeyFamily = { id: "other", color: SANKEY_REMAINDER_COLOR };

/** Legend order. */
const ALL_FAMILIES: ReadonlyArray<SankeyFamily> = [
  FAMILY_ANTHROPIC,
  FAMILY_OPENAI,
  FAMILY_XAI,
  FAMILY_GOOGLE,
  FAMILY_OTHER,
];

interface FamilyMatcher {
  readonly family: SankeyFamily;
  readonly tokens: ReadonlyArray<string>;
}

// First match wins.
const FAMILY_MATCHERS: ReadonlyArray<FamilyMatcher> = [
  { family: FAMILY_ANTHROPIC, tokens: ["claude", "anthropic"] },
  { family: FAMILY_OPENAI, tokens: ["gpt", "openai", "codex"] },
  { family: FAMILY_XAI, tokens: ["grok", "xai", "x-ai", "cursor"] },
  { family: FAMILY_GOOGLE, tokens: ["gemini", "gemma", "google", "antigravity"] },
];

const OPENAI_REASONING_MODEL = /^o[134](?:-|$)/;

function matchFamily(value: string): SankeyFamily | null {
  for (const matcher of FAMILY_MATCHERS) {
    if (matcher.tokens.some((token) => value.includes(token))) return matcher.family;
  }
  return null;
}

/**
 * Classifies a route by model name first (a harness such as Cursor reaches many vendors) and
 * falls back to the provider name for models whose name carries no vendor hint.
 */
function providerFamily(provider: string, model: string): SankeyFamily {
  const modelName = model.toLowerCase();
  const base = modelName.slice(modelName.lastIndexOf("/") + 1);
  if (OPENAI_REASONING_MODEL.test(base)) return FAMILY_OPENAI;
  return matchFamily(modelName) ?? matchFamily(provider.toLowerCase()) ?? FAMILY_OTHER;
}

export function providerFamilyColor(provider: string, model: string): string {
  return providerFamily(provider, model).color;
}

export interface SankeyNode {
  readonly id: string;
  readonly side: "alias" | "model";
  /**
   * Raw name (alias or model). Empty for the remainder node and for the literal-model alias
   * (`isLiteralAlias`); the component supplies translated text for both.
   */
  readonly label: string;
  readonly isRemainder: boolean;
  /** Left-column node for requests that named a concrete model rather than an alias. */
  readonly isLiteralAlias: boolean;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  /** Click target; extends from the bar across its label. */
  readonly hitX: number;
  readonly hitWidth: number;
  readonly labelX: number;
  readonly labelAnchor: "start" | "end";
  readonly textY: number;
  readonly subY: number;
  /** False when the band is shorter than `SANKEY_LABEL_MIN_BAND`: the node draws as a bar only. */
  readonly showLabel: boolean;
  /** False when the band is shorter than `SANKEY_SUB_LABEL_MIN_BAND`. */
  readonly showSub: boolean;
  readonly color: string;
  readonly requests: number;
  readonly tokens: number;
  readonly actualCostUsd: number;
  readonly virtualCostUsd: number;
  readonly cacheHitRate: number | null;
  /** Every request through this node failed. */
  readonly errored: boolean;
}

export interface SankeyLink {
  readonly id: string;
  /** Closed SVG path: `M ... C ... L ... C ... Z`. */
  readonly path: string;
  readonly fromId: string;
  readonly toId: string;
  readonly gradientId: string | null;
  /** `url(#gradient)` for family ribbons, a flat colour for the remainder. */
  readonly fill: string;
  readonly opacity: number;
  /** Source edge, so the component can build a translated hover title. */
  readonly edge: RoutingFlowEdge;
  readonly requests: number;
}

export interface SankeyGradient {
  readonly id: string;
  readonly familyId: SankeyFamilyId;
  readonly fromColor: string;
  readonly toColor: string;
}

export interface SankeyLayout {
  readonly width: number;
  readonly height: number;
  readonly empty: boolean;
  readonly leftNodes: ReadonlyArray<SankeyNode>;
  readonly rightNodes: ReadonlyArray<SankeyNode>;
  readonly links: ReadonlyArray<SankeyLink>;
  /** One gradient per family actually drawn. */
  readonly gradients: ReadonlyArray<SankeyGradient>;
  /** Families drawn on the right column, in legend order. */
  readonly families: ReadonlyArray<SankeyFamily>;
}

function sankeyGradientId(familyId: SankeyFamilyId): string {
  return `sankey-gradient-${familyId}`;
}

function formatCoordinate(value: number): string {
  const text = value.toFixed(1);
  const trimmed = text.endsWith(".0") ? text.slice(0, -2) : text;
  return trimmed === "-0" ? "0" : trimmed;
}

function point(x: number, y: number): string {
  return `${formatCoordinate(x)},${formatCoordinate(y)}`;
}

/**
 * Closed ribbon path between an alias bar slice and a model bar slice: a symmetric cubic Bézier
 * along the top edge, a straight drop down the model end, the mirrored Bézier back along the
 * bottom edge, closed. Control points sit at the horizontal midpoint on both curves.
 */
export function ribbonPath(
  x0: number,
  y0: number,
  h0: number,
  x1: number,
  y1: number,
  h1: number,
): string {
  const mid = (x0 + x1) / 2;
  return [
    `M${point(x0, y0)}`,
    `C${point(mid, y0)} ${point(mid, y1)} ${point(x1, y1)}`,
    `L${point(x1, y1 + h1)}`,
    `C${point(mid, y1 + h1)} ${point(mid, y0 + h0)} ${point(x0, y0 + h0)}`,
    "Z",
  ].join(" ");
}

const ALIAS_PREFIX = "alias:";
const MODEL_PREFIX = "model:";

function aliasNodeId(edge: RoutingFlowEdge): string {
  return edge.isRemainder ? SANKEY_OTHER_ALIAS_NODE_ID : `${ALIAS_PREFIX}${edge.requestedAlias}`;
}

function modelNodeId(edge: RoutingFlowEdge): string {
  return edge.isRemainder
    ? SANKEY_OTHER_NODE_ID
    : `${MODEL_PREFIX}${edge.resolvedProvider}/${edge.resolvedModel}`;
}

/** Edges that flow through `nodeId` (either column), for the client-side breakdown panel. */
export function filterEdgesForNode(
  edges: ReadonlyArray<RoutingFlowEdge>,
  nodeId: string,
): ReadonlyArray<RoutingFlowEdge> {
  return edges.filter((edge) => aliasNodeId(edge) === nodeId || modelNodeId(edge) === nodeId);
}

interface NodeGroup {
  readonly id: string;
  readonly label: string;
  readonly provider: string;
  readonly model: string;
  readonly isRemainder: boolean;
  readonly edges: RoutingFlowEdge[];
  requests: number;
  tokens: number;
  actualCostUsd: number;
  virtualCostUsd: number;
  cacheWeight: number;
  cacheWeightedRate: number;
  erroredRequests: number;
}

function addEdge(group: NodeGroup, edge: RoutingFlowEdge): void {
  group.edges.push(edge);
  group.requests += edge.requests;
  group.tokens += edge.tokens;
  group.actualCostUsd += edge.actualCostUsd;
  group.virtualCostUsd += edge.virtualCostUsd;
  if (edge.cacheHitRate !== null) {
    const weight = edge.tokens > 0 ? edge.tokens : edge.requests;
    group.cacheWeight += weight;
    group.cacheWeightedRate += edge.cacheHitRate * weight;
  }
  group.erroredRequests += Math.min(1, Math.max(0, edge.errorRate)) * edge.requests;
}

function sortColumn(groups: NodeGroup[]): void {
  // Busiest first; the remainder bucket is pinned last because it is a bucket, not a route.
  groups.sort((a, b) => {
    if (a.isRemainder !== b.isRemainder) return a.isRemainder ? 1 : -1;
    if (a.requests !== b.requests) return b.requests - a.requests;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
}

function bandHeight(part: number, whole: number, barHeight: number): number {
  if (whole === 0) return SANKEY_MIN_BAND_HEIGHT;
  return Math.max(SANKEY_MIN_BAND_HEIGHT, (part / whole) * barHeight);
}

function layoutHeight(edgeCount: number): number {
  const height =
    edgeCount * 20 < SANKEY_MAX_HEIGHT
      ? Math.max(SANKEY_MIN_HEIGHT, edgeCount * 34)
      : SANKEY_MAX_HEIGHT;
  return Math.min(SANKEY_MAX_HEIGHT, Math.max(SANKEY_MIN_HEIGHT, height));
}

const EMPTY_LAYOUT: SankeyLayout = {
  width: SANKEY_VIEW_BOX_WIDTH,
  height: SANKEY_MIN_HEIGHT,
  empty: true,
  leftNodes: [],
  rightNodes: [],
  links: [],
  gradients: [],
  families: [],
};

interface PlacedNode {
  readonly y: number;
  readonly height: number;
  cursor: number;
}

export function buildSankeyLayout(edges: ReadonlyArray<RoutingFlowEdge>): SankeyLayout {
  const totalRequests = edges.reduce((sum, edge) => sum + edge.requests, 0);
  if (edges.length === 0 || totalRequests === 0) return EMPTY_LAYOUT;

  const height = layoutHeight(edges.length);

  const aliasGroups = new Map<string, NodeGroup>();
  const modelGroups = new Map<string, NodeGroup>();
  for (const edge of edges) {
    const aliasId = aliasNodeId(edge);
    const modelId = modelNodeId(edge);
    let alias = aliasGroups.get(aliasId);
    if (alias === undefined) {
      alias = newGroup(
        aliasId,
        edge.isRemainder ? "" : edge.requestedAlias,
        "",
        "",
        edge.isRemainder,
      );
      aliasGroups.set(aliasId, alias);
    }
    let model = modelGroups.get(modelId);
    if (model === undefined) {
      model = newGroup(
        modelId,
        edge.isRemainder ? "" : edge.resolvedModel,
        edge.resolvedProvider,
        edge.resolvedModel,
        edge.isRemainder,
      );
      modelGroups.set(modelId, model);
    }
    addEdge(alias, edge);
    addEdge(model, edge);
  }

  const aliases = [...aliasGroups.values()];
  const models = [...modelGroups.values()];
  sortColumn(aliases);
  sortColumn(models);

  const placed = new Map<string, PlacedNode>();

  const layColumn = (groups: ReadonlyArray<NodeGroup>, side: "alias" | "model"): SankeyNode[] => {
    // Per-column scale: available height minus the inter-node gaps, per total request.
    let available = height - (groups.length - 1) * SANKEY_NODE_GAP;
    available = Math.max(available, SANKEY_MIN_BAND_HEIGHT * groups.length);
    const scale = available / totalRequests;

    const barX = side === "alias" ? SANKEY_LEFT_X - SANKEY_BAR_WIDTH : SANKEY_RIGHT_X;
    const nodes: SankeyNode[] = [];
    let y = 0;
    for (const group of groups) {
      const bandH = Math.max(SANKEY_MIN_BAND_HEIGHT, group.requests * scale);
      const cacheHitRate =
        group.cacheWeight > 0 ? group.cacheWeightedRate / group.cacheWeight : null;
      const errored = group.requests > 0 && group.erroredRequests >= group.requests;
      const showLabel = bandH >= SANKEY_LABEL_MIN_BAND;
      const showSub = bandH >= SANKEY_SUB_LABEL_MIN_BAND;
      // Two lines hug the top of the band; a single line is centred on it.
      const textY = !showSub && showLabel ? y + bandH / 2 + 4 : y + 12;
      const color =
        side === "alias" || group.isRemainder
          ? group.isRemainder
            ? SANKEY_REMAINDER_COLOR
            : SANKEY_ALIAS_COLOR
          : providerFamilyColor(group.provider, group.model);
      const hitX = side === "alias" ? Math.max(0, barX - HIT_LABEL_WIDTH) : barX;
      const hitWidth =
        side === "alias" ? barX + SANKEY_BAR_WIDTH - hitX : SANKEY_VIEW_BOX_WIDTH - barX;
      nodes.push({
        id: group.id,
        side,
        label: group.label,
        isRemainder: group.isRemainder,
        isLiteralAlias: side === "alias" && !group.isRemainder && group.label === "",
        x: barX,
        y,
        width: SANKEY_BAR_WIDTH,
        height: bandH,
        hitX,
        hitWidth,
        labelX: side === "alias" ? barX - LABEL_GUTTER : barX + SANKEY_BAR_WIDTH + LABEL_GUTTER,
        labelAnchor: side === "alias" ? "end" : "start",
        textY,
        subY: textY + 12,
        showLabel,
        showSub,
        color,
        requests: group.requests,
        tokens: group.tokens,
        actualCostUsd: group.actualCostUsd,
        virtualCostUsd: group.virtualCostUsd,
        cacheHitRate,
        errored,
      });
      placed.set(group.id, { y, height: bandH, cursor: y });
      y += bandH + SANKEY_NODE_GAP;
    }
    return nodes;
  };

  const leftNodes = layColumn(aliases, "alias");
  const rightNodes = layColumn(models, "model");

  // Ribbons stack against each node's cursor in the column's own order, so a bar is always
  // covered by its ribbons at that end.
  const links: SankeyLink[] = [];
  for (const alias of aliases) {
    for (const edge of alias.edges) {
      const modelId = modelNodeId(edge);
      const from = placed.get(alias.id);
      const to = placed.get(modelId);
      const model = modelGroups.get(modelId);
      if (from === undefined || to === undefined || model === undefined) continue;

      const fromH = bandHeight(edge.requests, alias.requests, from.height);
      const toH = bandHeight(edge.requests, model.requests, to.height);
      const y0 = from.cursor;
      const y1 = to.cursor;
      from.cursor += fromH;
      to.cursor += toH;

      const family = providerFamily(edge.resolvedProvider, edge.resolvedModel);
      const gradientId = edge.isRemainder ? null : sankeyGradientId(family.id);
      links.push({
        id: `${alias.id}->${modelId}`,
        path: ribbonPath(SANKEY_LEFT_X, y0, fromH, SANKEY_RIGHT_X, y1, toH),
        fromId: alias.id,
        toId: modelId,
        gradientId,
        fill: gradientId === null ? SANKEY_REMAINDER_COLOR : `url(#${gradientId})`,
        opacity: edge.isRemainder ? 0.24 : 0.35,
        edge,
        requests: edge.requests,
      });
    }
  }

  const presentFamilies = new Set<SankeyFamilyId>();
  for (const model of models) {
    if (!model.isRemainder) {
      presentFamilies.add(providerFamily(model.provider, model.model).id);
    }
  }
  const families = ALL_FAMILIES.filter((family) => presentFamilies.has(family.id));
  const gradients = families.map((family): SankeyGradient => ({
    id: sankeyGradientId(family.id),
    familyId: family.id,
    fromColor: SANKEY_ALIAS_COLOR,
    toColor: family.color,
  }));

  return {
    width: SANKEY_VIEW_BOX_WIDTH,
    height,
    empty: false,
    leftNodes,
    rightNodes,
    links,
    gradients,
    families,
  };
}

function newGroup(
  id: string,
  label: string,
  provider: string,
  model: string,
  isRemainder: boolean,
): NodeGroup {
  return {
    id,
    label,
    provider,
    model,
    isRemainder,
    edges: [],
    requests: 0,
    tokens: 0,
    actualCostUsd: 0,
    virtualCostUsd: 0,
    cacheWeight: 0,
    cacheWeightedRate: 0,
    erroredRequests: 0,
  };
}
