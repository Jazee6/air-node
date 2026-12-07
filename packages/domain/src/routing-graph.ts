export type RoutingGraphNode = {
  id: string;
  defaultOutboundId: string | null;
};

export type RoutingGraphOutbound = {
  id: string;
  type: string;
  targetNodeId: string | null;
};

export type RoutingGraphRule = {
  nodeId: string | null;
  enabled: boolean;
  action: "direct" | "block" | "outbound";
  outboundId: string | null;
};

export type CycleCheckResult = { hasCycle: false } | { hasCycle: true; cycle: string[] };

/**
 * 校验受管节点链式出站与路由策略构成的有向图是否无环（DAG）。
 * 任意节点经 defaultOutboundId 或已启用的节点级/全局路由规则引用指向目标节点的 managed_chain 出站时，
 * 建立有向边 sourceNode -> targetNode；存在自环（A -> A）或环路（A -> B -> ... -> A）时返回首条环路径。
 */
export function detectRoutingCycle(
  nodes: readonly RoutingGraphNode[],
  outbounds: readonly RoutingGraphOutbound[],
  rules: readonly RoutingGraphRule[],
): CycleCheckResult {
  const managedTargets = new Map<string, string>();
  for (const o of outbounds) {
    if (o.type === "managed_chain" && o.targetNodeId) {
      managedTargets.set(o.id, o.targetNodeId);
    }
  }
  if (managedTargets.size === 0) return { hasCycle: false };

  const nodeIds = new Set<string>();
  for (const n of nodes) nodeIds.add(n.id);
  for (const target of managedTargets.values()) nodeIds.add(target);
  for (const r of rules) {
    if (r.nodeId) nodeIds.add(r.nodeId);
  }

  const adj = new Map<string, Set<string>>();
  const addEdge = (from: string, to: string) => {
    let set = adj.get(from);
    if (!set) {
      set = new Set();
      adj.set(from, set);
    }
    set.add(to);
  };

  for (const n of nodes) {
    if (n.defaultOutboundId) {
      const target = managedTargets.get(n.defaultOutboundId);
      if (target) addEdge(n.id, target);
    }
  }

  for (const r of rules) {
    if (!r.enabled || r.action !== "outbound" || !r.outboundId) continue;
    const target = managedTargets.get(r.outboundId);
    if (!target) continue;
    if (r.nodeId !== null) {
      addEdge(r.nodeId, target);
    } else {
      // 全局规则作用于所有节点（必然包含目标节点自身，形成自环）
      for (const source of nodeIds) {
        addEdge(source, target);
      }
      addEdge(target, target);
    }
  }

  // 0 = unvisited, 1 = visiting (on stack), 2 = visited
  const color = new Map<string, 0 | 1 | 2>();
  const stack: string[] = [];
  const stackIndex = new Map<string, number>();

  const sortedNodes = [...nodeIds].sort();

  const dfs = (u: string): string[] | null => {
    color.set(u, 1);
    stackIndex.set(u, stack.length);
    stack.push(u);

    const neighbors = adj.get(u);
    if (neighbors) {
      for (const v of [...neighbors].sort()) {
        const state = color.get(v) ?? 0;
        if (state === 1) {
          const idx = stackIndex.get(v)!;
          return [...stack.slice(idx), v];
        }
        if (state === 0) {
          const cycle = dfs(v);
          if (cycle) return cycle;
        }
      }
    }

    stack.pop();
    stackIndex.delete(u);
    color.set(u, 2);
    return null;
  };

  for (const id of sortedNodes) {
    if ((color.get(id) ?? 0) === 0) {
      const cycle = dfs(id);
      if (cycle) return { hasCycle: true, cycle };
    }
  }

  return { hasCycle: false };
}

/**
 * 返回引用了指向 targetNodeId 的任意 managed_chain 出站的源节点 ID 列表（去重排序）。
 * 用于目标落地节点公网 IP、节点域名、证书或入站变化时自动重新推送源节点期望状态。
 */
export function chainSourceNodeIds(
  targetNodeId: string,
  nodes: readonly RoutingGraphNode[],
  outbounds: readonly RoutingGraphOutbound[],
  rules: readonly RoutingGraphRule[],
): string[] {
  const outboundIds = new Set<string>();
  for (const o of outbounds) {
    if (o.type === "managed_chain" && o.targetNodeId === targetNodeId) {
      outboundIds.add(o.id);
    }
  }
  if (outboundIds.size === 0) return [];

  const sources = new Set<string>();
  for (const n of nodes) {
    if (n.defaultOutboundId && outboundIds.has(n.defaultOutboundId)) {
      sources.add(n.id);
    }
  }
  for (const r of rules) {
    if (!r.enabled || r.action !== "outbound" || !r.outboundId || !outboundIds.has(r.outboundId)) continue;
    if (r.nodeId !== null) {
      sources.add(r.nodeId);
    } else {
      for (const n of nodes) {
        if (n.id !== targetNodeId) sources.add(n.id);
      }
    }
  }
  sources.delete(targetNodeId);
  return [...sources].sort();
}
