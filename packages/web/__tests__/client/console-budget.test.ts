import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { ConsoleBudgetStrip } from '../../src/client/pages/WorkbenchPage.js';

const usage = {
  tokens: 375,
  costUsd: 0.25,
  attempts: 3,
  reassignments: 1,
  activeFanout: 2,
  reservedTokens: 0,
  reservedCostUsd: 0,
  reservedAttempts: 0,
  reservedReassignments: 0,
  unknownCostCount: 0,
};

it('shows actual usage even without limits and does not invent a missing snapshot', () => {
  expect(renderToStaticMarkup(createElement(ConsoleBudgetStrip, { budget: null }))).toBe('');
  const html = renderToStaticMarkup(
    createElement(ConsoleBudgetStrip, {
      budget: { usage, limits: null, trip: null },
    }),
  );
  expect(html).toContain('console-budget-strip');
  expect(html).toContain('375 tokens');
  expect(html).toContain('$0.2500');
  expect(html).toContain('未设上限');
});

it.each([false, true])(
  'shows declared limits before and during a budget stop (%s)',
  (budgetStopActive) => {
    const html = renderToStaticMarkup(
      createElement(ConsoleBudgetStrip, {
        budget: {
          usage,
          trip: null,
          budgetStopActive,
          limits: {
            maxTokens: 500,
            maxCostUsd: 1,
            maxAttempts: 4,
            maxReassignments: 2,
            maxParallelFanout: 3,
          },
        },
      }),
    );
    for (const text of [
      '375 / 500 tokens',
      '$0.2500 / $1',
      '尝试 3 / 4',
      '改派 1 / 2',
      '并发 2 / 3',
    ])
      expect(html).toContain(text);
    expect(html.includes('已熔断')).toBe(budgetStopActive);
  },
);
