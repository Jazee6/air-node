import { describe, expect, it } from "vitest";
import { parseWireGuardConfig } from "./wireguard.ts";

const PRIV = "cF8yMzQ1Njc4OTAxMjM0NTY3ODkwMTIzNDU2Nzg5MDE=";
const PUB = "bmXOC+F1FxEMF9dyiK2H5/1SUtzH0JuVo51h2wPfgyo=";

describe("parseWireGuardConfig", () => {
  it("parses standard wgcf-profile.conf with dual-stack addresses and comments", () => {
    const conf = `
# wgcf profile
[Interface]
PrivateKey = ${PRIV}
Address = 172.16.0.2/32
Address = 2606:4700:110:8a36:dfab:abcd:1234:5678/128
DNS = 1.1.1.1
MTU = 1280

[Peer]
PublicKey = ${PUB}
AllowedIPs = 0.0.0.0/0, ::/0
Endpoint = engage.cloudflareclient.com:2408
`;
    const res = parseWireGuardConfig(conf);
    expect(res).toEqual({
      ok: true,
      config: {
        secretKey: PRIV,
        peerPublicKey: PUB,
        endpoint: "engage.cloudflareclient.com:2408",
        localAddresses: ["172.16.0.2/32", "2606:4700:110:8a36:dfab:abcd:1234:5678/128"],
        mtu: 1280,
      },
    });
  });

  it("parses comma-separated reserved bytes and IPv6 endpoint", () => {
    const conf = `
[Interface]
PrivateKey = ${PRIV}
Address = 172.16.0.2/32, fd01::2
Reserved = [12, 34, 56]
MTU = 1420

[Peer]
PublicKey = ${PUB}
Endpoint = [2606:4700:d0::a29f:c001]:2408
`;
    const res = parseWireGuardConfig(conf);
    expect(res).toEqual({
      ok: true,
      config: {
        secretKey: PRIV,
        peerPublicKey: PUB,
        endpoint: "[2606:4700:d0::a29f:c001]:2408",
        localAddresses: ["172.16.0.2/32", "fd01::2/128"],
        reserved: [12, 34, 56],
        mtu: 1420,
      },
    });
  });

  it("parses base64 3-byte client_id in Reserved", () => {
    const conf = `
[Interface]
PrivateKey = ${PRIV}
Address = 172.16.0.2/32
Reserved = AQID

[Peer]
PublicKey = ${PUB}
Endpoint = 162.159.192.1:2408
`;
    const res = parseWireGuardConfig(conf);
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.config.reserved).toEqual([1, 2, 3]);
  });

  it("rejects missing or invalid fields", () => {
    expect(parseWireGuardConfig("")).toEqual({ ok: false, error: "empty_config" });
    expect(parseWireGuardConfig("[Interface]\nPrivateKey = bad")).toEqual({ ok: false, error: "invalid_secret_key" });
    expect(
      parseWireGuardConfig(`[Interface]\nPrivateKey = ${PRIV}\nAddress = 172.16.0.2/32\n[Peer]\nPublicKey = ${PUB}`),
    ).toEqual({
      ok: false,
      error: "missing_endpoint",
    });
    expect(
      parseWireGuardConfig(
        `[Interface]\nPrivateKey = ${PRIV}\nAddress = 172.16.0.2/32\nMTU = 100\n[Peer]\nPublicKey = ${PUB}\nEndpoint = 1.2.3.4:51820`,
      ),
    ).toEqual({ ok: false, error: "invalid_mtu" });
    expect(
      parseWireGuardConfig(
        `[Interface]\nPrivateKey = ${PRIV}\nAddress = ::::/128\n[Peer]\nPublicKey = ${PUB}\nEndpoint = 1.2.3.4:51820`,
      ),
    ).toEqual({ ok: false, error: "invalid_local_address" });
    expect(
      parseWireGuardConfig(
        `[Interface]\nPrivateKey = ${PRIV}\nAddress = 172.16.0.2/32\n[Peer]\nPublicKey = ${PUB}\nEndpoint = [::::]:51820`,
      ),
    ).toEqual({ ok: false, error: "invalid_endpoint" });
    expect(
      parseWireGuardConfig(
        `[Interface]\nPrivateKey = ${PRIV}\nAddress = 172.16.0.2/32\n[Peer]\nPublicKey = ${PUB}\nEndpoint = 127.0.0.1:51820`,
      ),
    ).toEqual({ ok: false, error: "invalid_endpoint" });
    expect(
      parseWireGuardConfig(
        `[Interface]\nPrivateKey = ${PRIV}\nAddress = 172.16.0.2/32\n[Peer]\nPublicKey = ${PUB}\nEndpoint = [0::1]:51820`,
      ),
    ).toEqual({ ok: false, error: "invalid_endpoint" });
  });
});
