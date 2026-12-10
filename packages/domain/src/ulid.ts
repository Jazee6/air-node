const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/** 生成 ULID：48 位毫秒时间戳 + 80 位随机数，Crockford Base32 编码，共 26 个字符。 */
export function ulid(now: number = Date.now()): string {
  if (!Number.isInteger(now) || now < 0 || now > 0xffff_ffff_ffff) {
    throw new RangeError("ULID timestamp out of range");
  }
  let time = "";
  let t = now;
  for (let i = 0; i < 10; i++) {
    time = ALPHABET[t % 32] + time;
    t = Math.floor(t / 32);
  }
  const bytes = crypto.getRandomValues(new Uint8Array(10));
  let random = "";
  // 80 位随机数 = 16 个 5 位分组
  let buffer = 0;
  let bits = 0;
  for (const byte of bytes) {
    buffer = (buffer << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      random += ALPHABET[(buffer >> bits) & 31];
    }
    buffer &= (1 << bits) - 1;
  }
  return time + random;
}

/** 返回指定毫秒时间戳对应的最小 ULID（用于按主键范围查询/清理） */
export function ulidMin(now: number): string {
  const clamped = Math.max(0, Math.floor(now));
  if (clamped > 0xffff_ffff_ffff) {
    throw new RangeError("ULID timestamp out of range");
  }
  let time = "";
  let t = clamped;
  for (let i = 0; i < 10; i++) {
    time = ALPHABET[t % 32] + time;
    t = Math.floor(t / 32);
  }
  return time + "0000000000000000";
}

/** 解析 ULID 中的毫秒时间戳。 */
export function ulidTime(id: string): number {
  if (!/^[0-9A-HJKMNP-TV-Z]{26}$/.test(id)) throw new TypeError("Invalid ULID");
  let t = 0;
  for (const ch of id.slice(0, 10)) t = t * 32 + ALPHABET.indexOf(ch);
  return t;
}
