import { describe, expect, it } from "vite-plus/test";
import type { RoutingFlowEdge } from "@t3tools/contracts";

import {
  SANKEY_LABEL_MIN_BAND,
  SANKEY_LEFT_X,
  SANKEY_MAX_HEIGHT,
  SANKEY_MIN_BAND_HEIGHT,
  SANKEY_MIN_HEIGHT,
  SANKEY_OTHER_ALIAS_NODE_ID,
  SANKEY_OTHER_NODE_ID,
  SANKEY_REMAINDER_COLOR,
  SANKEY_RIGHT_X,
  SANKEY_VIEW_BOX_WIDTH,
  buildSankeyLayout,
  filterEdgesForNode,
  providerFamilyColor,
  ribbonPath,
  type SankeyNode,
} from "./sankeyLayout.ts";

function edge(overrides: Partial<RoutingFlowEdge> = {}): RoutingFlowEdge {
  return {
    requestedAlias: "auto",
    resolvedProvider: "claudeAgent",
    resolvedModel: "claude-opus-4-5",
    isRemainder: false,
    requests: 100,
    sessions: 10,
    tokens: 10_000,
    actualCostUsd: 1,
    virtualCostUsd: 2,
    cacheHitRate: 0.5,
    errorRate: 0,
    recentThreads: [],
    ...overrides,
  };
}

const PATH_PATTERN =
  /^M-?[\d.]+,-?[\d.]+ C-?[\d.]+,-?[\d.]+ -?[\d.]+,-?[\d.]+ -?[\d.]+,-?[\d.]+ L-?[\d.]+,-?[\d.]+ C-?[\d.]+,-?[\d.]+ -?[\d.]+,-?[\d.]+ -?[\d.]+,-?[\d.]+ Z$/;

function expectNoOverlap(nodes: ReadonlyArray<SankeyNode>) {
  const sorted = nodes.toSorted((a, b) => a.y - b.y);
  for (let i = 1; i < sorted.length; i++) {
    const previous = sorted[i - 1]!;
    expect(sorted[i]!.y).toBeGreaterThanOrEqual(previous.y + previous.height);
  }
}

describe("providerFamilyColor", () => {
  it("maps each harness family to its colour", () => {
    expect(providerFamilyColor("claudeAgent", "claude-sonnet-4-5")).toBe("#d97757");
    expect(providerFamilyColor("anthropic", "x")).toBe("#d97757");
    expect(providerFamilyColor("codex", "gpt-5-codex")).toBe("#10a37f");
    expect(providerFamilyColor("openai", "o3-mini")).toBe("#10a37f");
    expect(providerFamilyColor("cursor", "grok-4")).toBe("#8b5cf6");
    expect(providerFamilyColor("cursor", "auto")).toBe("#8b5cf6");
    expect(providerFamilyColor("antigravity", "gemini-3-pro")).toBe("#3b82f6");
    expect(providerFamilyColor("google", "unknown")).toBe("#3b82f6");
  });

  it("classifies by model before provider and falls back to the neutral colour", () => {
    expect(providerFamilyColor("cursor", "claude-sonnet-4-5")).toBe("#d97757");
    expect(providerFamilyColor("mystery", "mystery-model")).toBe("#64748b");
  });
});

describe("ribbonPath", () => {
  it("builds a symmetric closed cubic Bézier path", () => {
    expect(ribbonPath(190, 0, 10, 870, 20, 10)).toBe(
      "M190,0 C530,0 530,20 870,20 L870,30 C530,30 530,10 190,10 Z",
    );
  });
});

describe("buildSankeyLayout", () => {
  it("returns an empty layout for no edges or zero requests", () => {
    for (const edges of [[], [edge({ requests: 0 })]]) {
      const layout = buildSankeyLayout(edges);
      expect(layout.empty).toBe(true);
      expect(layout.width).toBe(SANKEY_VIEW_BOX_WIDTH);
      expect(layout.height).toBe(SANKEY_MIN_HEIGHT);
      expect(layout.leftNodes).toEqual([]);
      expect(layout.rightNodes).toEqual([]);
      expect(layout.links).toEqual([]);
    }
  });

  it("lays out a single edge as one node per side and one ribbon", () => {
    const layout = buildSankeyLayout([edge()]);
    expect(layout.empty).toBe(false);
    expect(layout.leftNodes.map((node) => node.id)).toEqual(["alias:auto"]);
    expect(layout.rightNodes.map((node) => node.id)).toEqual(["model:claudeAgent/claude-opus-4-5"]);
    expect(layout.links).toHaveLength(1);
    expect(layout.height).toBe(SANKEY_MIN_HEIGHT);
    expect(layout.rightNodes[0]!.color).toBe("#d97757");
    expect(layout.leftNodes[0]!.color).toBe("#4a5568");
    expect(layout.leftNodes[0]!.x + layout.leftNodes[0]!.width).toBe(SANKEY_LEFT_X);
    expect(layout.rightNodes[0]!.x).toBe(SANKEY_RIGHT_X);
    expect(layout.gradients).toEqual([
      {
        id: "sankey-gradient-anthropic",
        familyId: "anthropic",
        fromColor: "#4a5568",
        toColor: "#d97757",
      },
    ]);
    expect(layout.links[0]!.fill).toBe("url(#sankey-gradient-anthropic)");
  });

  it("fans out and fans in across aliases and models", () => {
    const edges = [
      edge({ requestedAlias: "auto", resolvedProvider: "claudeAgent", requests: 60 }),
      edge({
        requestedAlias: "auto",
        resolvedProvider: "codex",
        resolvedModel: "gpt-5-codex",
        requests: 40,
      }),
      edge({
        requestedAlias: "ui",
        resolvedProvider: "codex",
        resolvedModel: "gpt-5-codex",
        requests: 30,
      }),
    ];
    const layout = buildSankeyLayout(edges);
    expect(layout.leftNodes.map((node) => [node.id, node.requests])).toEqual([
      ["alias:auto", 100],
      ["alias:ui", 30],
    ]);
    expect(layout.rightNodes.map((node) => [node.id, node.requests])).toEqual([
      ["model:codex/gpt-5-codex", 70],
      ["model:claudeAgent/claude-opus-4-5", 60],
    ]);
    expect(layout.links).toHaveLength(3);
    expect(layout.families.map((family) => family.id)).toEqual(["anthropic", "openai"]);

    // A bar is exactly covered by the ribbons that touch it.
    const codex = layout.rightNodes.find((node) => node.id === "model:codex/gpt-5-codex")!;
    expect(layout.links.filter((link) => link.toId === codex.id)).toHaveLength(2);
    expectNoOverlap(layout.leftNodes);
    expectNoOverlap(layout.rightNodes);
  });

  it("folds the remainder into a pinned-last grey node on each side", () => {
    const layout = buildSankeyLayout([
      edge({ requests: 5 }),
      edge({
        requestedAlias: "",
        resolvedProvider: "",
        resolvedModel: "",
        isRemainder: true,
        requests: 500,
      }),
    ]);
    const lastLeft = layout.leftNodes.at(-1)!;
    const lastRight = layout.rightNodes.at(-1)!;
    expect(lastLeft.id).toBe(SANKEY_OTHER_ALIAS_NODE_ID);
    expect(lastRight.id).toBe(SANKEY_OTHER_NODE_ID);
    expect(lastRight.isRemainder).toBe(true);
    expect(lastRight.color).toBe(SANKEY_REMAINDER_COLOR);
    const remainderLink = layout.links.find((link) => link.toId === SANKEY_OTHER_NODE_ID)!;
    expect(remainderLink.gradientId).toBeNull();
    expect(remainderLink.fill).toBe(SANKEY_REMAINDER_COLOR);
    // The remainder is larger than the route but stays last.
    expect(lastRight.requests).toBeGreaterThan(layout.rightNodes[0]!.requests);
    expect(layout.families.map((family) => family.id)).toEqual(["anthropic"]);
  });

  it("never overlaps nodes and keeps every node at least the minimum band", () => {
    const edges = Array.from({ length: 24 }, (_, index) =>
      edge({
        requestedAlias: `alias-${index % 5}`,
        resolvedProvider: "codex",
        resolvedModel: `model-${index}`,
        requests: index === 0 ? 100_000 : index + 1,
      }),
    );
    const layout = buildSankeyLayout(edges);
    expect(layout.height).toBe(SANKEY_MAX_HEIGHT);
    expectNoOverlap(layout.leftNodes);
    expectNoOverlap(layout.rightNodes);
    for (const node of [...layout.leftNodes, ...layout.rightNodes]) {
      expect(node.height).toBeGreaterThanOrEqual(SANKEY_MIN_BAND_HEIGHT);
      expect(node.y).toBeGreaterThanOrEqual(0);
    }
  });

  it("clamps height between the minimum and maximum", () => {
    expect(buildSankeyLayout([edge()]).height).toBe(SANKEY_MIN_HEIGHT);
    const many = Array.from({ length: 12 }, (_, index) =>
      edge({ resolvedModel: `m-${index}`, resolvedProvider: "codex" }),
    );
    const { height } = buildSankeyLayout(many);
    expect(height).toBeGreaterThanOrEqual(SANKEY_MIN_HEIGHT);
    expect(height).toBeLessThanOrEqual(SANKEY_MAX_HEIGHT);
  });

  it("emits valid SVG path strings for every ribbon", () => {
    const layout = buildSankeyLayout([
      edge({ requests: 70 }),
      edge({
        requestedAlias: "ui",
        resolvedProvider: "antigravity",
        resolvedModel: "gemini-3",
        requests: 30,
      }),
    ]);
    expect(layout.links.length).toBeGreaterThan(0);
    for (const link of layout.links) {
      expect(link.path).toMatch(PATH_PATTERN);
      expect(link.path).not.toContain("NaN");
    }
  });

  it("suppresses labels on bands below labelMinBand and sub lines below the sub threshold", () => {
    const layout = buildSankeyLayout([
      edge({ requestedAlias: "big", resolvedModel: "big-model", requests: 100_000 }),
      edge({ requestedAlias: "tiny", resolvedModel: "tiny-model", requests: 1 }),
    ]);
    const big = layout.leftNodes.find((node) => node.id === "alias:big")!;
    const tiny = layout.leftNodes.find((node) => node.id === "alias:tiny")!;
    expect(big.showLabel).toBe(true);
    expect(big.showSub).toBe(true);
    expect(tiny.height).toBeLessThan(SANKEY_LABEL_MIN_BAND);
    expect(tiny.showLabel).toBe(false);
    expect(tiny.showSub).toBe(false);
  });

  it("is deterministic", () => {
    const edges = [
      edge({ requestedAlias: "a", requests: 10 }),
      edge({ requestedAlias: "b", requests: 10, resolvedModel: "claude-haiku" }),
    ];
    expect(buildSankeyLayout(edges)).toEqual(buildSankeyLayout(edges));
  });
});

describe("filterEdgesForNode", () => {
  const edges = [
    edge({ requestedAlias: "auto", resolvedProvider: "claudeAgent", resolvedModel: "opus" }),
    edge({ requestedAlias: "auto", resolvedProvider: "codex", resolvedModel: "gpt-5" }),
    edge({ requestedAlias: "ui", resolvedProvider: "codex", resolvedModel: "gpt-5" }),
    edge({ requestedAlias: "", resolvedProvider: "", resolvedModel: "", isRemainder: true }),
  ];

  it("filters by alias node", () => {
    expect(filterEdgesForNode(edges, "alias:auto")).toEqual([edges[0], edges[1]]);
    expect(filterEdgesForNode(edges, "alias:ui")).toEqual([edges[2]]);
  });

  it("filters by model node", () => {
    expect(filterEdgesForNode(edges, "model:codex/gpt-5")).toEqual([edges[1], edges[2]]);
  });

  it("filters the remainder nodes on either side", () => {
    expect(filterEdgesForNode(edges, SANKEY_OTHER_NODE_ID)).toEqual([edges[3]]);
    expect(filterEdgesForNode(edges, SANKEY_OTHER_ALIAS_NODE_ID)).toEqual([edges[3]]);
  });

  it("returns nothing for unknown nodes", () => {
    expect(filterEdgesForNode(edges, "alias:nope")).toEqual([]);
  });
});
