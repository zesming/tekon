import { Fragment, type ReactNode } from 'react';

/**
 * Zero-dependency, XSS-safe Markdown renderer built strictly with React elements
 * (never uses dangerouslySetInnerHTML). Supports headings, GFM tables, fenced
 * code blocks, blockquotes, ordered/unordered/task lists, horizontal rules,
 * inline code, bold, italic, strikethrough, and safe HTTP(S)/mailto links.
 */

const SAFE_LINK_SCHEME = /^(?:https?:|mailto:)/iu;
const MAX_TABLE_COLS = 20;
const MAX_TABLE_CELLS = 1000;
const MAX_INLINE_DEPTH = 6;

function isWhitespaceChar(ch: string): boolean {
  const code = ch.charCodeAt(0);
  if (code <= 32) {
    return code === 32 || (code >= 9 && code <= 13);
  }
  return /\s/u.test(ch);
}

function hasUnescapedPipe(line: string): boolean {
  for (let i = 0; i < line.length; i += 1) {
    if (line[i] === '\\' && i + 1 < line.length) {
      i += 1;
      continue;
    }
    if (line[i] === '|') return true;
  }
  return false;
}

function splitTableRow(
  line: string,
  options?: { maxCols?: number; truncateAt?: number },
): string[] | null {
  const trimmed = line.trim();
  if (!trimmed) return [];

  const start = trimmed.startsWith('|') ? 1 : 0;
  let end = trimmed.length;
  if (end > start && trimmed[end - 1] === '|') {
    let backslashes = 0;
    for (let k = end - 2; k >= start && trimmed[k] === '\\'; k -= 1) {
      backslashes += 1;
    }
    if (backslashes % 2 === 0) {
      end -= 1;
    }
  }

  const cells: string[] = [];
  let current = '';
  const maxCols = options?.maxCols;
  const truncateAt = options?.truncateAt;

  for (let i = start; i < end; i += 1) {
    const ch = trimmed[i]!;
    if (ch === '\\' && i + 1 < end) {
      const next = trimmed[i + 1]!;
      if (next === '|') {
        current += '|';
        i += 1;
        continue;
      }
      if (next === '\\') {
        current += '\\\\';
        i += 1;
        continue;
      }
    }
    if (ch === '|') {
      cells.push(current.trim());
      current = '';
      if (truncateAt !== undefined && cells.length >= truncateAt) {
        return cells;
      }
      if (maxCols !== undefined && cells.length >= maxCols) {
        // There is still another cell after this unescaped pipe -> exceeds maxCols
        return null;
      }
      continue;
    }
    current += ch;
  }

  cells.push(current.trim());
  if (maxCols !== undefined && cells.length > maxCols) {
    return null;
  }
  return cells;
}

function parseTableHeaderAndSeparator(
  lines: string[],
  i: number,
): string[] | null {
  if (i + 1 >= lines.length) return null;
  const headerTrimmed = (lines[i] ?? '').trim();
  const sepTrimmed = (lines[i + 1] ?? '').trim();
  if (
    !hasUnescapedPipe(headerTrimmed) ||
    !hasUnescapedPipe(sepTrimmed) ||
    !sepTrimmed.includes('-')
  ) {
    return null;
  }

  const headerCells = splitTableRow(headerTrimmed, { maxCols: MAX_TABLE_COLS });
  if (!headerCells || headerCells.length === 0) return null;

  const sepCells = splitTableRow(sepTrimmed, { maxCols: MAX_TABLE_COLS });
  if (!sepCells || sepCells.length !== headerCells.length) return null;
  if (!sepCells.every((c) => /^:?-{2,}:?$/u.test(c))) return null;

  return headerCells;
}

/**
 * Strictly O(N) single-pass inline Markdown scanner (no regex backtracking).
 * Uses monotonic fail watermarks for unclosed delimiters so adversarial inputs
 * like `"[a](".repeat(16000)` or `"[".repeat(50000)` complete in linear time.
 */
function parseInline(
  text: string,
  keyPrefix: string,
  depth = 0,
): ReactNode[] {
  const len = text.length;
  if (len === 0) return [];
  if (depth >= MAX_INLINE_DEPTH) return [text];

  const nodes: ReactNode[] = [];
  let plainStart = 0;
  let i = 0;
  let idx = 0;
  // Watermarks: indices guaranteed to have no valid closing delimiter before them
  let codeFailUntil = -1;
  let noParenUntil = -1;

  const flushPlain = (end: number) => {
    if (end > plainStart) {
      nodes.push(text.slice(plainStart, end));
    }
  };

  while (i < len) {
    const ch = text[i]!;

    // 1. Inline code: `...`
    if (ch === '`' && i >= codeFailUntil) {
      let j = i + 1;
      while (j < len && text[j] !== '`' && text[j] !== '\n') {
        j += 1;
      }
      if (j < len && text[j] === '`') {
        if (j > i + 1) {
          flushPlain(i);
          const key = `${keyPrefix}-${idx++}`;
          nodes.push(
            <code key={key} className="wb-md-inline-code">
              {text.slice(i + 1, j)}
            </code>,
          );
          i = j + 1;
          plainStart = i;
          continue;
        }
      } else {
        codeFailUntil = j;
      }
      i += 1;
      continue;
    }

    // 2. Link: [label](href) — strictly O(N) via noParenUntil watermark
    if (ch === '[') {
      let j = i + 1;
      while (
        j < len &&
        text[j] !== '[' &&
        text[j] !== ']' &&
        text[j] !== '\n'
      ) {
        j += 1;
      }
      if (j > i + 1 && j + 1 < len && text[j] === ']' && text[j + 1] === '(') {
        const urlStart = j + 2;
        if (urlStart > noParenUntil) {
          let k = urlStart;
          while (k < len && text[k] !== ')' && !isWhitespaceChar(text[k]!)) {
            k += 1;
          }
          if (k < len && text[k] === ')') {
            if (k > urlStart) {
              const label = text.slice(i + 1, j);
              const href = text.slice(urlStart, k);
              flushPlain(i);
              const key = `${keyPrefix}-${idx++}`;
              if (SAFE_LINK_SCHEME.test(href)) {
                nodes.push(
                  <a
                    key={key}
                    href={href}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="wb-md-link"
                  >
                    {label}
                  </a>,
                );
              } else {
                nodes.push(<Fragment key={key}>{text.slice(i, k + 1)}</Fragment>);
              }
              i = k + 1;
              plainStart = i;
              continue;
            }
          } else {
            // Either reached EOF or hit whitespace before any ')'
            noParenUntil = k;
          }
        }
      }
      i += 1;
      continue;
    }

    // 3. Bold: **...**
    if (ch === '*' && i + 1 < len && text[i + 1] === '*') {
      let j = i + 2;
      while (j < len && text[j] !== '*' && text[j] !== '\n') {
        j += 1;
      }
      if (j > i + 2 && j + 1 < len && text[j] === '*' && text[j + 1] === '*') {
        flushPlain(i);
        const key = `${keyPrefix}-${idx++}`;
        nodes.push(
          <strong key={key}>
            {parseInline(text.slice(i + 2, j), `${key}-b`, depth + 1)}
          </strong>,
        );
        i = j + 2;
        plainStart = i;
        continue;
      }
    }

    // 4. Bold: __...__
    if (ch === '_' && i + 1 < len && text[i + 1] === '_') {
      let j = i + 2;
      while (j < len && text[j] !== '_' && text[j] !== '\n') {
        j += 1;
      }
      if (j > i + 2 && j + 1 < len && text[j] === '_' && text[j + 1] === '_') {
        flushPlain(i);
        const key = `${keyPrefix}-${idx++}`;
        nodes.push(
          <strong key={key}>
            {parseInline(text.slice(i + 2, j), `${key}-b`, depth + 1)}
          </strong>,
        );
        i = j + 2;
        plainStart = i;
        continue;
      }
      i += 1;
      continue;
    }

    // 5. Strikethrough: ~~...~~
    if (ch === '~' && i + 1 < len && text[i + 1] === '~') {
      let j = i + 2;
      while (j < len && text[j] !== '~' && text[j] !== '\n') {
        j += 1;
      }
      if (j > i + 2 && j + 1 < len && text[j] === '~' && text[j + 1] === '~') {
        flushPlain(i);
        const key = `${keyPrefix}-${idx++}`;
        nodes.push(
          <del key={key}>
            {parseInline(text.slice(i + 2, j), `${key}-s`, depth + 1)}
          </del>,
        );
        i = j + 2;
        plainStart = i;
        continue;
      }
      i += 1;
      continue;
    }

    // 6. Italic: *...*
    if (ch === '*') {
      let j = i + 1;
      while (j < len && text[j] !== '*' && text[j] !== '\n') {
        j += 1;
      }
      if (j > i + 1 && j < len && text[j] === '*') {
        flushPlain(i);
        const key = `${keyPrefix}-${idx++}`;
        nodes.push(
          <em key={key}>
            {parseInline(text.slice(i + 1, j), `${key}-i`, depth + 1)}
          </em>,
        );
        i = j + 1;
        plainStart = i;
        continue;
      }
    }

    i += 1;
  }

  flushPlain(len);
  return nodes;
}

function isBlockStarter(lines: string[], i: number): boolean {
  const line = lines[i] ?? '';
  const trimmed = line.trim();
  if (!trimmed) return true;
  if (/^```/u.test(trimmed)) return true;
  if (/^#{1,6}\s+/u.test(trimmed)) return true;
  if (/^(?:-{3,}|\*{3,}|_{3,})$/u.test(trimmed)) return true;
  if (/^>\s?/u.test(trimmed)) return true;
  if (/^[-*+]\s+/u.test(trimmed)) return true;
  if (/^\d+\.\s+/u.test(trimmed)) return true;
  if (parseTableHeaderAndSeparator(lines, i) !== null) {
    return true;
  }
  return false;
}

function renderParagraphBlock(paraLines: string[], key: string): ReactNode {
  return (
    <p key={key} className="wb-md-p">
      {paraLines.map((pl, pi) => (
        <Fragment key={pi}>
          {pi > 0 ? <br /> : null}
          {parseInline(pl, `${key}-p-${pi}`)}
        </Fragment>
      ))}
    </p>
  );
}

export function MarkdownContent({
  content,
  compact = false,
  className,
  testId,
}: {
  content: string;
  compact?: boolean;
  className?: string;
  testId?: string;
}) {
  // Normalize CRLF, CR, and Unicode line/paragraph separators (\u2028 / \u2029)
  // so regex `.` and line boundaries stay 100% consistent.
  const lines = content.replace(/\r\n?|\u2028|\u2029/gu, '\n').split('\n');
  const blocks: ReactNode[] = [];
  let i = 0;
  let blockKey = 0;

  while (i < lines.length) {
    const startI = i;
    const rawLine = lines[i] ?? '';
    const trimmed = rawLine.trim();

    if (!trimmed) {
      i += 1;
      continue;
    }

    // 1. Fenced code block
    const fenceMatch = trimmed.match(/^```([A-Za-z0-9_+-]*)\s*$/u);
    if (fenceMatch) {
      const lang = fenceMatch[1] || '';
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !(lines[i] ?? '').trim().startsWith('```')) {
        codeLines.push(lines[i] ?? '');
        i += 1;
      }
      if (i < lines.length) i += 1; // consume closing ```
      blocks.push(
        <div key={`b-${blockKey++}`} className="wb-md-code-wrap">
          {lang ? <div className="wb-md-code-lang">{lang}</div> : null}
          <pre className="wb-md-code">
            <code>{codeLines.join('\n')}</code>
          </pre>
        </div>,
      );
      continue;
    }

    // 2. Headings (# .. ######) — strictly O(N) reverse-scan for optional trailing #
    const headingMatch = trimmed.match(/^(#{1,6})\s+(.+)$/u);
    if (headingMatch) {
      const level = Math.min(4, headingMatch[1]!.length);
      let text = (headingMatch[2] ?? '').trimEnd();
      let end = text.length;
      while (end > 0 && text[end - 1] === '#') end -= 1;
      if (end < text.length && end > 0 && /\s/u.test(text[end - 1]!)) {
        text = text.slice(0, end).trimEnd();
      }
      const key = `b-${blockKey++}`;
      const children = parseInline(text, key);
      if (level === 1) blocks.push(<h1 key={key} className="wb-md-h1">{children}</h1>);
      else if (level === 2) blocks.push(<h2 key={key} className="wb-md-h2">{children}</h2>);
      else if (level === 3) blocks.push(<h3 key={key} className="wb-md-h3">{children}</h3>);
      else blocks.push(<h4 key={key} className="wb-md-h4">{children}</h4>);
      i += 1;
      continue;
    }

    // 3. Horizontal rule
    if (/^(?:-{3,}|\*{3,}|_{3,})$/u.test(trimmed)) {
      blocks.push(<hr key={`b-${blockKey++}`} className="wb-md-hr" />);
      i += 1;
      continue;
    }

    // 4. GFM Table (bounded by MAX_TABLE_COLS & MAX_TABLE_CELLS; degrades to paragraph on overflow)
    const headerCells = parseTableHeaderAndSeparator(lines, i);
    if (headerCells) {
      const tableRawLines: string[] = [lines[i] ?? '', lines[i + 1] ?? ''];
      i += 2; // skip header + separator
      const rows: string[][] = [];
      let totalCells = headerCells.length;
      let exceededCellLimit = totalCells > MAX_TABLE_CELLS;

      while (i < lines.length) {
        const rawRow = lines[i] ?? '';
        const rowLine = rawRow.trim();
        if (!rowLine || !hasUnescapedPipe(rowLine)) break;
        tableRawLines.push(rawRow);
        if (!exceededCellLimit) {
          totalCells += headerCells.length;
          if (totalCells > MAX_TABLE_CELLS) {
            exceededCellLimit = true;
          } else {
            const parsedRow = splitTableRow(rowLine, {
              truncateAt: headerCells.length,
            });
            rows.push(parsedRow ?? []);
          }
        }
        i += 1;
      }

      const key = `b-${blockKey++}`;
      if (exceededCellLimit) {
        blocks.push(renderParagraphBlock(tableRawLines, key));
      } else {
        blocks.push(
          <div key={key} className="wb-md-table-wrap">
            <table className="wb-md-table">
              <thead>
                <tr>
                  {headerCells.map((cell, ci) => (
                    <th key={ci}>{parseInline(cell, `${key}-th-${ci}`)}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {rows.map((row, ri) => (
                  <tr key={ri}>
                    {headerCells.map((_, ci) => (
                      <td key={ci}>
                        {parseInline(row[ci] ?? '', `${key}-td-${ri}-${ci}`)}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>,
        );
      }
      continue;
    }

    // 5. Blockquote
    if (/^>\s?/u.test(trimmed)) {
      const quoteLines: string[] = [];
      while (i < lines.length && /^>\s?/u.test((lines[i] ?? '').trim())) {
        quoteLines.push((lines[i] ?? '').trim().replace(/^>\s?/u, ''));
        i += 1;
      }
      const key = `b-${blockKey++}`;
      blocks.push(
        <blockquote key={key} className="wb-md-quote">
          {quoteLines.map((ql, qi) => (
            <div key={qi}>{parseInline(ql, `${key}-q-${qi}`)}</div>
          ))}
        </blockquote>,
      );
      continue;
    }

    // 6. Unordered / task list
    if (/^[-*+]\s+/u.test(trimmed)) {
      const items: { checked?: boolean; text: string }[] = [];
      while (i < lines.length) {
        const l = (lines[i] ?? '').trim();
        const m = l.match(/^[-*+]\s+(.+)$/u);
        if (!m) break;
        const body = m[1] ?? '';
        const task = body.match(/^\[( |x|X)\]\s+(.*)$/u);
        if (task) {
          items.push({
            checked: task[1]!.toLowerCase() === 'x',
            text: task[2] ?? '',
          });
        } else {
          items.push({ text: body });
        }
        i += 1;
      }
      if (items.length > 0) {
        const key = `b-${blockKey++}`;
        blocks.push(
          <ul key={key} className="wb-md-ul">
            {items.map((item, li) => (
              <li key={li} className={item.checked !== undefined ? 'wb-md-task' : undefined}>
                {item.checked !== undefined ? (
                  <span className="wb-md-check" aria-hidden="true">
                    {item.checked ? '☑' : '☐'}
                  </span>
                ) : null}
                <span>{parseInline(item.text, `${key}-li-${li}`)}</span>
              </li>
            ))}
          </ul>,
        );
        continue;
      }
    }

    // 7. Ordered list
    if (/^\d+\.\s+/u.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length) {
        const l = (lines[i] ?? '').trim();
        const m = l.match(/^\d+\.\s+(.+)$/u);
        if (!m) break;
        items.push(m[1] ?? '');
        i += 1;
      }
      if (items.length > 0) {
        const key = `b-${blockKey++}`;
        blocks.push(
          <ol key={key} className="wb-md-ol">
            {items.map((item, li) => (
              <li key={li}>{parseInline(item, `${key}-ol-${li}`)}</li>
            ))}
          </ol>,
        );
        continue;
      }
    }

    // 8. Explicit Tekon truncation marker callout
    if (/^\[已截断：.+\]$/u.test(trimmed)) {
      blocks.push(
        <div key={`b-${blockKey++}`} className="wb-md-truncated">
          {trimmed}
        </div>,
      );
      i += 1;
      continue;
    }

    // 9. Paragraph (merge contiguous non-block lines; guaranteed forward progress)
    const paraLines: string[] = [rawLine];
    i = Math.max(i + 1, startI + 1);
    while (i < lines.length && !isBlockStarter(lines, i)) {
      paraLines.push(lines[i] ?? '');
      i += 1;
    }
    blocks.push(renderParagraphBlock(paraLines, `b-${blockKey++}`));
  }

  return (
    <div
      className={`wb-md${compact ? ' wb-md-compact' : ''}${className ? ` ${className}` : ''}`}
      data-testid={testId}
    >
      {blocks}
    </div>
  );
}
