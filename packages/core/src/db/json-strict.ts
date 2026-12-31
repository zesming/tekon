/**
 * Strict JSON object parser shared across migrations, Hub/Project DB stores,
 * handoff digests, and budget identity verification.
 *
 * - Rejects non-string / null / undefined / NUL-byte containing inputs
 * - Rejects duplicate top-level object keys (preventing SQLite first-key vs
 *   JS JSON.parse last-key divergence!)
 * - Rejects arrays, primitives, and JSON `null`
 */

export type StrictJsonObjectResult =
  | { ok: true; value: Record<string, unknown> }
  | { ok: false; reason: string };

function hasDuplicateTopLevelKeys(raw: string): boolean {
  let i = 0;
  const len = raw.length;
  const skipWs = () => {
    while (i < len && (raw[i] === ' ' || raw[i] === '\t' || raw[i] === '\r' || raw[i] === '\n')) {
      i++;
    }
  };
  const readString = (): string | null => {
    if (raw[i] !== '"') return null;
    const start = i;
    i++;
    while (i < len) {
      const ch = raw[i]!;
      if (ch === '\\') {
        i += 2;
        continue;
      }
      if (ch === '"') {
        i++;
        try {
          return JSON.parse(raw.slice(start, i)) as string;
        } catch {
          return null;
        }
      }
      i++;
    }
    return null;
  };
  const skipValue = (): boolean => {
    skipWs();
    if (i >= len) return false;
    const ch = raw[i]!;
    if (ch === '"') return readString() !== null;
    if (ch === '{' || ch === '[') {
      const open = ch;
      const close = open === '{' ? '}' : ']';
      let depth = 1;
      i++;
      while (i < len && depth > 0) {
        const c = raw[i]!;
        if (c === '"') {
          if (readString() === null) return false;
          continue;
        }
        if (c === open) depth++;
        else if (c === close) depth--;
        i++;
      }
      return depth === 0;
    }
    while (i < len && raw[i] !== ',' && raw[i] !== '}' && raw[i] !== ']' && !/\s/u.test(raw[i]!)) {
      i++;
    }
    return true;
  };

  skipWs();
  if (raw[i] !== '{') return false;
  i++;
  const keys = new Set<string>();
  while (i < len) {
    skipWs();
    if (raw[i] === '}') return false;
    const key = readString();
    if (key === null) return false;
    if (keys.has(key)) return true;
    keys.add(key);
    skipWs();
    if (raw[i] !== ':') return false;
    i++;
    if (!skipValue()) return false;
    skipWs();
    if (raw[i] === ',') {
      i++;
      continue;
    }
    if (raw[i] === '}') return false;
    return false;
  }
  return false;
}

export function parseJsonObjectStrict(raw: unknown): StrictJsonObjectResult {
  if (typeof raw !== 'string') {
    return { ok: false, reason: 'NOT_A_STRING' };
  }
  if (raw.includes('\u0000')) {
    return { ok: false, reason: 'CONTAINS_NUL_BYTE' };
  }
  if (hasDuplicateTopLevelKeys(raw)) {
    return { ok: false, reason: 'DUPLICATE_TOP_LEVEL_KEYS' };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, reason: 'MALFORMED_JSON' };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, reason: 'NOT_A_JSON_OBJECT' };
  }
  return { ok: true, value: parsed as Record<string, unknown> };
}
