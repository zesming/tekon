import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import { MarkdownContent } from '../../src/client/components/workbench/MarkdownContent.js';

describe('MarkdownContent', () => {
  it('renders headings, lists, tables, fenced code blocks, quotes, and inline emphasis', () => {
    const md = [
      '# 主标题',
      '',
      '包含 **加粗**、`行内代码` 与 [安全链接](https://example.com/docs)。',
      '',
      '> 引用段落',
      '',
      '- [x] 已完成项',
      '- 普通列表项',
      '',
      '| 列1 | 列2 |',
      '| --- | --- |',
      '| 值A | 值B |',
      '',
      '```ts',
      'export const x = 1;',
      '```',
    ].join('\n');

    const html = renderToStaticMarkup(MarkdownContent({ content: md }));
    expect(html).toContain('<h1 class="wb-md-h1">主标题</h1>');
    expect(html).toContain('<strong>加粗</strong>');
    expect(html).toContain('<code class="wb-md-inline-code">行内代码</code>');
    expect(html).toContain('href="https://example.com/docs"');
    expect(html).toContain('<blockquote class="wb-md-quote">');
    expect(html).toContain('<table class="wb-md-table">');
    expect(html).toContain('<th>列1</th>');
    expect(html).toContain('<td>值B</td>');
    expect(html).toContain('<div class="wb-md-code-lang">ts</div>');
    expect(html).toContain('export const x = 1;');
  });

  it('neutralizes raw HTML and unsafe javascript:/vbscript:/data: links without XSS', () => {
    const malicious =
      '<script>alert(1)</script> and [click](javascript:alert(2)) and [UP](JAVASCRIPT:alert(3)) and [vb](vbscript:msgbox(1)) and [data](data:text/html,hi)';
    const html = renderToStaticMarkup(MarkdownContent({ content: malicious }));
    expect(html).not.toContain('<script>');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html.toLowerCase()).not.toContain('href="javascript:');
    expect(html.toLowerCase()).not.toContain('href="vbscript:');
    expect(html.toLowerCase()).not.toContain('href="data:');
  });

  it('handles Unicode line separators (U+2028/U+2029) and huge pathological inputs in linear time without hanging', () => {
    const unicodeList = '- item one\u2028continuation\n1. ordered\u2029next';
    const html = renderToStaticMarkup(MarkdownContent({ content: unicodeList }));
    expect(html).toContain('item one');
    expect(html).toContain('ordered');

    const start = Date.now();
    const hugeHeading = `# a${' '.repeat(50_000)}x`;
    const hugeBrackets = '['.repeat(50_000);
    const hugeUnclosedLinks = '[a]('.repeat(16_000);
    const pathologicalHtml = renderToStaticMarkup(
      MarkdownContent({
        content: `${hugeHeading}\n\n${hugeBrackets}\n\n${hugeUnclosedLinks}`,
      }),
    );
    expect(Date.now() - start).toBeLessThan(100);
    expect(pathologicalHtml).toContain('[a](');
    expect(pathologicalHtml).not.toContain('<a ');
  });

  it('supports escaped pipes (\\|) in GFM table cells without mis-splitting columns', () => {
    const md = [
      '| 表达式 | 说明 |',
      '| --- | --- |',
      '| a \\| b | 管道符不拆列 |',
      '| 普通值 | 尾转义 \\| |',
      '| 行尾无竖线 | 末尾转义 \\|',
    ].join('\n');

    const html = renderToStaticMarkup(MarkdownContent({ content: md }));
    expect(html).toContain('<table class="wb-md-table">');
    expect(html).toContain('<td>a | b</td>');
    expect(html).toContain('<td>管道符不拆列</td>');
    expect(html).toContain('<td>尾转义 |</td>');
    expect(html).toContain('<td>末尾转义 |</td>');
    // Exactly 2 header columns and 2 cells per row (6 total <td>)
    expect(html.match(/<th\b/gu)?.length).toBe(2);
    expect(html.match(/<td\b/gu)?.length).toBe(6);
  });

  it('degrades oversized or column-mismatched tables to plain paragraphs to prevent DOM amplification DoS', () => {
    // 1. 256 x 256 table (> MAX_TABLE_COLS = 20 and > MAX_TABLE_CELLS = 1000)
    const wideHeader = `| ${Array.from({ length: 256 }, (_, i) => `c${i}`).join(' | ')} |`;
    const wideSep = `| ${Array.from({ length: 256 }, () => '---').join(' | ')} |`;
    const wideBody = Array.from({ length: 256 }, () => '| x |').join('\n');
    const wideStart = Date.now();
    const wideHtml = renderToStaticMarkup(
      MarkdownContent({ content: `${wideHeader}\n${wideSep}\n${wideBody}` }),
    );
    expect(Date.now() - wideStart).toBeLessThan(100);
    expect(wideHtml).not.toContain('<table');
    expect(wideHtml).not.toContain('<td');
    expect(wideHtml).toContain('<p class="wb-md-p">');

    // 2. Valid column count (10 <= 20) but total cells > MAX_TABLE_CELLS (10 * 105 = 1050 > 1000)
    const tallHeader = `| ${Array.from({ length: 10 }, (_, i) => `h${i}`).join(' | ')} |`;
    const tallSep = `| ${Array.from({ length: 10 }, () => '---').join(' | ')} |`;
    const tallBody = Array.from({ length: 105 }, (_, r) => `| r${r} | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 |`).join('\n');
    const tallHtml = renderToStaticMarkup(
      MarkdownContent({ content: `${tallHeader}\n${tallSep}\n${tallBody}` }),
    );
    expect(tallHtml).not.toContain('<table');
    expect(tallHtml).not.toContain('<td');
    expect(tallHtml).toContain('<p class="wb-md-p">');

    // 3. Mismatched separator column count (3 header cols vs 2 separator cols)
    const mismatched = ['| a | b | c |', '| --- | --- |', '| 1 | 2 | 3 |'].join('\n');
    const mismatchedHtml = renderToStaticMarkup(MarkdownContent({ content: mismatched }));
    expect(mismatchedHtml).not.toContain('<table');
    expect(mismatchedHtml).toContain('<p class="wb-md-p">');
  });
});
