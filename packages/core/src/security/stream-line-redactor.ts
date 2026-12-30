import { redactSecrets } from './secrets.js';

const SHARED_PEM_BEGIN_RE =
  /-----BEGIN\s+[A-Z0-9 ]*(?:PRIVATE KEY|PGP PRIVATE KEY BLOCK)-----/iu;
const SHARED_PEM_END_RE =
  /-----END\s+[A-Z0-9 ]*(?:PRIVATE KEY|PGP PRIVATE KEY BLOCK)-----/iu;

export interface SharedStreamingLineRedactorOptions {
  /** Optional max character cap for emitted safe lines (e.g. 400 for Worker progress tails). */
  maxEmittedLineChars?: number;
  /** Maximum chars buffered per logical line before switching to bounded oversized-line suppression. Defaults to 4096. */
  maxLogicalLineChars?: number;
}

/**
 * Exact O(1)-memory character-by-character Deterministic Finite Automaton (DFA) matching
 * `/-----BEGIN\s+[A-Z0-9 ]*(?:PRIVATE KEY|PGP PRIVATE KEY BLOCK)-----/iu` (when `!inPem`) and
 * `/-----END\s+[A-Z0-9 ]*(?:PRIVATE KEY|PGP PRIVATE KEY BLOCK)-----/iu` (when `inPem`).
 *
 * Because it consumes strictly one character at a time with bounded state (no truncated rolling
 * window), PEM boundary detection on oversized lines is MATHEMATICALLY IDENTICAL across EVERY
 * possible chunking (1-char, 7-char, 4095/4096, or single-chunk) even for arbitrarily long headers
 * (e.g. `-----BEGIN` + 500 spaces + `PRIVATE KEY-----`)!
 */
function createPemTransitionDfa(
  getInPem: () => boolean,
  setInPem: (v: boolean) => void,
): { feed: (text: string) => void; reset: () => void } {
  let stage: 'prefix' | 'ws' | 'body' = 'prefix';
  let inLeadingWs = false;
  let closingDashes = 0;
  let prefixTail = '';
  let bodyTail = '';

  const resetDfa = () => {
    stage = 'prefix';
    inLeadingWs = false;
    closingDashes = 0;
    prefixTail = '';
    bodyTail = '';
  };

  const isWsChar = (ch: string) =>
    ch === ' ' || ch === '\t' || ch === '\f' || ch === '\v' || /\s/u.test(ch);
  // Exact JS `/iu` Unicode case-folding equivalence across ALL 1,114,112 code points:
  // ONLY ASCII 'a'..'z', U+017F ('ſ' -> 'S'), and U+212A ('K' -> 'K') fold to ASCII [A-Z] under `/iu`!
  // NEVER call `ch.toUpperCase()` because e.g. 'ı' (U+0131) -> 'I' and 'ß' (U+00DF) -> 'SS',
  // NEITHER of which matches `/^[A-Z]$/iu` (R4-12)!
  const foldIuUpper = (ch: string): string => {
    const code = ch.charCodeAt(0);
    if (code >= 97 && code <= 122) return String.fromCharCode(code - 32);
    if (code === 0x017f) return 'S';
    if (code === 0x212a) return 'K';
    return ch;
  };
  const isBodyIdentOrSpace = (ch: string): boolean => {
    if (ch.length !== 1) return false;
    if (ch === ' ') return true;
    const u = foldIuUpper(ch);
    if (u.length !== 1) return false;
    const c = u.charCodeAt(0);
    return (c >= 65 && c <= 90) || (c >= 48 && c <= 57);
  };

  const hasRequiredSuffixBeforeDashes = (tail: string): boolean => {
    return tail.endsWith('PRIVATE KEY') || tail.endsWith('PGP PRIVATE KEY BLOCK');
  };

  const feedCharToPrefix = (ch: string) => {
    const targetPrefix = getInPem() ? '-----END' : '-----BEGIN';
    prefixTail = (prefixTail + foldIuUpper(ch)).slice(-targetPrefix.length);
    if (prefixTail === targetPrefix) {
      stage = 'ws';
      inLeadingWs = false;
      closingDashes = 0;
      prefixTail = '';
      bodyTail = '';
    }
  };

  const feedChar = (ch: string) => {
    if (stage === 'prefix') {
      feedCharToPrefix(ch);
      return;
    }
    if (stage === 'ws') {
      if (isWsChar(ch)) {
        stage = 'body';
        inLeadingWs = true;
        closingDashes = 0;
        bodyTail = ch === ' ' ? ' ' : '';
        return;
      }
      resetDfa();
      feedCharToPrefix(ch);
      return;
    }
    // stage === 'body'
    if (closingDashes > 0) {
      if (ch === '-') {
        closingDashes += 1;
        if (closingDashes === 5) {
          setInPem(!getInPem());
          resetDfa();
        }
        return;
      }
      // Non-dash after 1..4 closing dashes breaks `[A-Z0-9 ]*` and CANNOT continue body;
      // replay the buffered dashes + `ch` to prefix matcher in case dashes started a new `-----BEGIN`/`-----END`.
      const prevDashes = closingDashes;
      resetDfa();
      for (let d = 0; d < prevDashes; d += 1) {
        feedCharToPrefix('-');
      }
      feedCharToPrefix(ch);
      return;
    }
    if (inLeadingWs && isWsChar(ch)) {
      if (ch === ' ') {
        bodyTail = (bodyTail + ' ').slice(-32);
      } else {
        bodyTail = '';
      }
      return;
    }
    if (isBodyIdentOrSpace(ch)) {
      inLeadingWs = false;
      bodyTail = (bodyTail + foldIuUpper(ch)).slice(-32);
      return;
    }
    if (ch === '-' && !inLeadingWs && hasRequiredSuffixBeforeDashes(bodyTail)) {
      closingDashes = 1;
      return;
    }
    // Any disallowed char (including stray '-' starting a fresh '-----BEGIN'/'-----END') resets DFA cleanly
    resetDfa();
    feedCharToPrefix(ch);
  };

  return {
    feed(text: string) {
      for (let i = 0; i < text.length; i += 1) {
        feedChar(text[i]!);
      }
    },
    reset: resetDfa,
  };
}

/**
 * Mathematically chunk-invariant, O(1)-memory streaming line redactor shared by BOTH
 * ACP adapters (`createAcpDeltaRedactor`) and Worker progress streaming (`createStreamingLineRedactor`).
 *
 * Guarantees BIT-FOR-BIT identical output regardless of how input is chunked (1-byte chunks,
 * 7-byte chunks, cross-4096 chunks, arbitrarily long PEM headers with 200+ spaces, CRLF split
 * across chunks, or full single-chunk input):
 * - Logical lines `<= maxLogicalLineChars` (default 4096) are processed with a sequential same-line PEM
 *   state machine (`-----END ...----------BEGIN ...-----`) covering ALL `PRIVATE KEY` and
 *   `PGP PRIVATE KEY BLOCK` headers.
 * - Logical lines `> maxLogicalLineChars` emit AT MOST ONE `'[REDACTED:OVERSIZED_UNTERMINATED_LINE]'`
 *   (if and only if the logical line began OUTSIDE a PEM block; lines starting inside a PEM block are
 *   completely suppressed including any trailing text after `END`), while continuously tracking PEM
 *   `BEGIN`/`END` transitions through an exact O(1)-memory character-by-character DFA.
 */
export function createSharedStreamingLineRedactor(
  onRedactedLine: (safeLine: string) => void,
  options?: SharedStreamingLineRedactorOptions,
): {
  push: (chunk: string) => void;
  pushLine: (completeLine: string) => void;
  flush: () => void;
} {
  const MAX_LINE = options?.maxLogicalLineChars ?? 4096;
  const maxOut = options?.maxEmittedLineChars;

  let inPemBlock = false;
  let lineStartedInPem = false;
  let lineHasChars = false;
  let lineLen = 0;
  let lineBuf = '';
  let oversized = false;
  let pendingCr = false;

  const pemDfa = createPemTransitionDfa(
    () => inPemBlock,
    (v) => {
      inPemBlock = v;
    },
  );

  const emitSafeText = (raw: string) => {
    if (!raw.trim()) return;
    const redacted = redactSecrets(raw).content;
    const capped = maxOut !== undefined ? redacted.slice(0, maxOut) : redacted;
    if (capped.trim()) {
      onRedactedLine(capped);
    }
  };

  const appendSegmentToCurrentLine = (seg: string) => {
    if (seg.length === 0) return;
    if (!lineHasChars) {
      lineHasChars = true;
      lineStartedInPem = inPemBlock;
    }
    if (oversized) {
      lineLen += seg.length;
      pemDfa.feed(seg);
      return;
    }
    if (lineLen + seg.length <= MAX_LINE) {
      lineBuf += seg;
      lineLen += seg.length;
      return;
    }
    // Transition current logical line from normal -> oversized (identical for 1 chunk OR 1-byte chunks!)
    oversized = true;
    lineLen += seg.length;
    if (!lineStartedInPem) {
      onRedactedLine('[REDACTED:OVERSIZED_UNTERMINATED_LINE]');
    }
    const prefix = lineBuf;
    lineBuf = '';
    pemDfa.reset();
    pemDfa.feed(prefix);
    pemDfa.feed(seg);
  };

  const finishCurrentLine = () => {
    if (!lineHasChars) return;
    const wasOversized = oversized;
    const rawLine = lineBuf;
    lineHasChars = false;
    lineLen = 0;
    lineBuf = '';
    oversized = false;
    pemDfa.reset();

    if (wasOversized) {
      // Oversized line already emitted its single deterministic placeholder (if !lineStartedInPem)
      // and already updated `inPemBlock` via the exact O(1) character-by-character DFA.
      return;
    }

    // Short logical line (<= MAX_LINE): sequential same-line PEM state machine
    let cursor = 0;
    while (cursor < rawLine.length) {
      const slice = rawLine.slice(cursor);
      if (inPemBlock) {
        const endMatch = SHARED_PEM_END_RE.exec(slice);
        if (!endMatch) return;
        inPemBlock = false;
        cursor += endMatch.index + endMatch[0].length;
        continue;
      }
      const beginMatch = SHARED_PEM_BEGIN_RE.exec(slice);
      if (beginMatch) {
        const before = slice.slice(0, beginMatch.index);
        emitSafeText(before);
        onRedactedLine('[REDACTED:PRIVATE_KEY]');
        inPemBlock = true;
        cursor += beginMatch.index + beginMatch[0].length;
        continue;
      }
      emitSafeText(slice);
      return;
    }
  };

  const pushRaw = (chunk: string) => {
    if (chunk.length === 0) return;
    let startIdx = 0;
    if (pendingCr) {
      pendingCr = false;
      if (chunk[0] === '\n') {
        finishCurrentLine();
        startIdx = 1;
      } else {
        appendSegmentToCurrentLine('\r');
      }
    }
    let segStart = startIdx;
    for (let i = startIdx; i < chunk.length; i += 1) {
      const ch = chunk[i];
      if (ch === '\n') {
        if (i > segStart) {
          appendSegmentToCurrentLine(chunk.slice(segStart, i));
        }
        finishCurrentLine();
        segStart = i + 1;
      } else if (ch === '\r') {
        if (i + 1 < chunk.length) {
          if (chunk[i + 1] === '\n') {
            if (i > segStart) {
              appendSegmentToCurrentLine(chunk.slice(segStart, i));
            }
            finishCurrentLine();
            i += 1;
            segStart = i + 1;
          }
        } else {
          if (i > segStart) {
            appendSegmentToCurrentLine(chunk.slice(segStart, i));
          }
          pendingCr = true;
          segStart = chunk.length;
        }
      }
    }
    if (segStart < chunk.length) {
      appendSegmentToCurrentLine(chunk.slice(segStart));
    }
  };

  return {
    push(chunk: string) {
      pushRaw(chunk);
    },
    pushLine(completeLine: string) {
      if (pendingCr) {
        pendingCr = false;
        appendSegmentToCurrentLine('\r');
      }
      if (lineHasChars) {
        finishCurrentLine();
      }
      pushRaw(completeLine);
      if (pendingCr) {
        pendingCr = false;
        appendSegmentToCurrentLine('\r');
      }
      finishCurrentLine();
    },
    flush() {
      if (pendingCr) {
        pendingCr = false;
        appendSegmentToCurrentLine('\r');
      }
      finishCurrentLine();
      inPemBlock = false;
      pemDfa.reset();
    },
  };
}
