import { describe, expect, it } from 'vitest';
import { formatTraceLine } from '../../src/client/components/workbench/trace-format.js';

describe('formatTraceLine', () => {
  it('formats complete NDJSON events from claude, codex and agy', () => {
    expect(formatTraceLine('{"type":"system","subtype":"init","model":"claude-sonnet-4-5","tools":["Read","Grep"]}'))
      .toEqual({ kind: 'info', text: '⚙ 初始化会话 (claude-sonnet-4-5) · 2 个可用工具' });
    expect(formatTraceLine('{"type":"item.started","item":{"type":"mcp_tool_call"}}'))
      .toEqual({ kind: 'tool', text: '🔧 调用工具: mcp_tool_call' });
    expect(formatTraceLine('{"type":"item.completed","item":{"type":"agent_message","text":"完成审查"}}'))
      .toEqual({ kind: 'result', text: '✓ 完成 agent_message: 完成审查' });
    expect(formatTraceLine('{"event":"step_update","step_update":{"step_index":24,"step_type":"agent_response","state":"DONE"}}'))
      .toEqual({ kind: 'info', text: '▶ 步骤 #24 agent_response (DONE)' });
    expect(formatTraceLine('{"event":"result","result":{"status":"SUCCESS","response":"Design complete"}}'))
      .toEqual({ kind: 'result', text: '✓ 执行完成 (SUCCESS): Design complete' });
  });

  it('formats backend-truncated NDJSON lines without leaking raw JSON', () => {
    const truncatedStep =
      '{"event":"step_update","step_update":{"step_index":24,"step_type":"agent_response","state":"ACTIVE","content":"long truncated';
    expect(formatTraceLine(truncatedStep)).toEqual({
      kind: 'info',
      text: '▶ 步骤 #24 agent_response (ACTIVE)',
    });

    const truncatedResult =
      '{"event":"result","result":{"conversation_id":"b412b10c-930a-44ae-8aa3-d1614ab0bc82","status":"SUCCESS","response":"Meanwhile I\'ll read the design doc.\\nThe c';
    expect(formatTraceLine(truncatedResult)).toEqual({
      kind: 'result',
      text: "✓ 执行完成 (SUCCESS): Meanwhile I'll read the design doc. The c",
    });

    const truncatedItem =
      '{"type":"item.completed","item":{"type":"web_search","text":"partial';
    expect(formatTraceLine(truncatedItem)).toEqual({
      kind: 'result',
      text: '✓ 完成 web_search',
    });
  });

  it('highlights errors in plain text and JSON lines', () => {
    expect(formatTraceLine('HTTP 429 rate limit exceeded').kind).toBe('error');
    expect(formatTraceLine('{"type":"error","message":"Provider unavailable"}')).toEqual({
      kind: 'error',
      text: '⛔ Provider unavailable',
    });
  });
});
