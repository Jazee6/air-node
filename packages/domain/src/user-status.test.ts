import { describe, expect, it } from "vitest";
import { availableNodeIds, userStatus } from "./user-status.ts";

const base = { disabled: false, expiresAt: null, quotaBytes: null, usageBytes: 0 };

describe("userStatus", () => {
  it("默认启用", () => {
    expect(userStatus(base, 1000)).toBe("active");
  });

  it("禁用优先于到期与超额", () => {
    expect(userStatus({ disabled: true, expiresAt: 1, quotaBytes: 1, usageBytes: 5 }, 1000)).toBe("disabled");
  });

  it("到期优先于超额", () => {
    expect(userStatus({ ...base, expiresAt: 1, quotaBytes: 1, usageBytes: 5 }, 1000)).toBe("expired");
  });

  it("now ≥ expiresAt 即到期", () => {
    expect(userStatus({ ...base, expiresAt: 1000 }, 999)).toBe("active");
    expect(userStatus({ ...base, expiresAt: 1000 }, 1000)).toBe("expired");
  });

  it("usage ≥ quota 即超额；不限配额时永不超额", () => {
    expect(userStatus({ ...base, quotaBytes: 100, usageBytes: 99 }, 0)).toBe("active");
    expect(userStatus({ ...base, quotaBytes: 100, usageBytes: 100 }, 0)).toBe("over_quota");
    expect(userStatus({ ...base, quotaBytes: 0, usageBytes: 0 }, 0)).toBe("over_quota");
    expect(userStatus({ ...base, usageBytes: 1e15 }, 0)).toBe("active");
  });
});

describe("availableNodeIds", () => {
  const memberships = [
    { groupId: "g1", nodeId: "n1" },
    { groupId: "g1", nodeId: "n2" },
    { groupId: "g2", nodeId: "n2" },
    { groupId: "g3", nodeId: "n3" },
  ];

  it("节点组授权的并集", () => {
    expect([...availableNodeIds({ ...base, groupIds: ["g1", "g2"] }, memberships, 0)].sort()).toEqual(["n1", "n2"]);
  });

  it("不可用的用户没有可用节点", () => {
    expect(availableNodeIds({ ...base, disabled: true, groupIds: ["g1"] }, memberships, 0).size).toBe(0);
  });
});
