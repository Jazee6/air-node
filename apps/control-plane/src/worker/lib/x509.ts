/**
 * 读取 X.509 证书的少量字段（不引入解析库）：只解析 DER 结构中到 validity 为止的部分。
 */

type Tlv = { tag: number; start: number; end: number };

function readTlv(der: Uint8Array, offset: number): Tlv {
  const tag = der[offset];
  let len = der[offset + 1];
  if (tag === undefined || len === undefined) throw new Error("truncated DER");
  let start = offset + 2;
  if (len & 0x80) {
    const n = len & 0x7f;
    if (n === 0 || n > 4) throw new Error("unsupported DER length");
    len = 0;
    for (let i = 0; i < n; i++) len = len * 256 + (der[start + i] ?? 0);
    start += n;
  }
  const end = start + len;
  if (end > der.length) throw new Error("truncated DER");
  return { tag, start, end };
}

function children(der: Uint8Array, parent: Tlv): Tlv[] {
  const out: Tlv[] = [];
  for (let at = parent.start; at < parent.end;) {
    const tlv = readTlv(der, at);
    out.push(tlv);
    at = tlv.end;
  }
  return out;
}

function parseTime(der: Uint8Array, tlv: Tlv): Date {
  const s = new TextDecoder().decode(der.subarray(tlv.start, tlv.end));
  // UTCTime：YYMMDDHHMMSSZ（YY < 50 为 20YY）；GeneralizedTime：YYYYMMDDHHMMSSZ
  const m =
    tlv.tag === 0x17
      ? s.match(/^(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})Z$/)
      : s.match(/^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})Z$/);
  if (!m) throw new Error(`unsupported time ${s}`);
  let year = Number(m[1]);
  if (tlv.tag === 0x17) year += year < 50 ? 2000 : 1900;
  return new Date(Date.UTC(year, Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6])));
}

/** 证书的有效期；格式不对时抛出 */
export function certificateValidity(der: Uint8Array): { notBefore: Date; notAfter: Date } {
  const cert = readTlv(der, 0);
  const tbs = children(der, cert)[0];
  if (!tbs) throw new Error("no tbsCertificate");
  const fields = children(der, tbs);
  // [0] version 可选；之后依次为 serialNumber、signature、issuer、validity
  const offset = fields[0]?.tag === 0xa0 ? 1 : 0;
  const validity = fields[offset + 3];
  if (!validity || validity.tag !== 0x30) throw new Error("no validity");
  const [notBefore, notAfter] = children(der, validity);
  if (!notBefore || !notAfter) throw new Error("bad validity");
  return { notBefore: parseTime(der, notBefore), notAfter: parseTime(der, notAfter) };
}

/** 证书链中的第一张（叶子）证书 PEM */
export function leafPem(chain: string): string | null {
  const match = chain.match(/-----BEGIN CERTIFICATE-----[A-Za-z0-9+/=\s]+-----END CERTIFICATE-----/);
  return match ? `${match[0]}\n` : null;
}
