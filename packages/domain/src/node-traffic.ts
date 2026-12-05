/** 节点流量与节点流量上限（ADR-0007）：纯函数，无 IO。Agent（Go）中有同样的公式，两端必须一致。 */

/** 计费方向：只算出站、入站与出站合计、取两者中较大的一个 */
export const NODE_TRAFFIC_DIRECTIONS = ["out", "both", "max"] as const;
export type NodeTrafficDirection = (typeof NODE_TRAFFIC_DIRECTIONS)[number];

/** 节点流量首次达到上限的这个比例时记一条预警事件（每周期一次） */
export const NODE_TRAFFIC_WARN_RATIO = 0.9;

/** 按计费方向折算的网卡流量 */
export function directedBytes(rx: number, tx: number, direction: NodeTrafficDirection): number {
  switch (direction) {
    case "out":
      return tx;
    case "both":
      return rx + tx;
    case "max":
      return Math.max(rx, tx);
  }
}

/** 本周期的网卡计数与管理员校准带来的偏移 */
export type NodeTrafficCounter = { rx: number; tx: number; offset: number };

/** 节点流量 = max(0, 校准偏移 + 按计费方向折算的网卡流量) */
export function nodeTrafficBytes(c: NodeTrafficCounter, direction: NodeTrafficDirection): number {
  return Math.max(0, c.offset + directedBytes(c.rx, c.tx, direction));
}

/** 节点超限：设置了节点流量上限且节点流量达到上限 */
export function isNodeOverCap(capBytes: number | null, trafficBytes: number): boolean {
  return capBytes !== null && trafficBytes >= capBytes;
}

/** 节点流量是否已达到预警线（含超限） */
export function isNodeNearCap(capBytes: number | null, trafficBytes: number): boolean {
  return capBytes !== null && trafficBytes >= capBytes * NODE_TRAFFIC_WARN_RATIO;
}
