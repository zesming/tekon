export interface FormattedTraceLine {
  kind: 'info' | 'tool' | 'result' | 'error' | 'assistant';
  text: string;
}

/**
 * Formats raw provider NDJSON stream lines (agy / claude-code / codex) into
 * clean, human-readable single-line summaries with error highlights (UX #6).
 */
export function formatTraceLine(raw: string): FormattedTraceLine {
  const trimmed = raw.trim();
  if (!trimmed) return { kind: 'info', text: '' };
  if (!trimmed.startsWith('{')) {
    const isErr = /error|failed|denied|exception|429|503/iu.test(trimmed);
    return { kind: isErr ? 'error' : 'info', text: trimmed };
  }
  try {
    const obj = JSON.parse(trimmed) as Record<string, unknown>;
    const type = typeof obj.type === 'string' ? obj.type : '';
    const subtype = typeof obj.subtype === 'string' ? obj.subtype : '';

    if (type === 'init' || (type === 'system' && subtype === 'init')) {
      const model = typeof obj.model === 'string' ? obj.model : '';
      const toolCount = Array.isArray(obj.tools) ? obj.tools.length : 0;
      return {
        kind: 'info',
        text: `⚙ 初始化会话${model ? ` (${model})` : ''}${toolCount > 0 ? ` · ${toolCount} 个可用工具` : ''}`,
      };
    }

    if (type === 'tool_use' || (type === 'item.started' && typeof obj.item === 'object')) {
      const name =
        typeof obj.name === 'string'
          ? obj.name
          : typeof obj.tool_name === 'string'
            ? obj.tool_name
            : (obj.item as Record<string, unknown> | undefined)?.type
              ? String((obj.item as Record<string, unknown>).type)
              : 'tool';
      return { kind: 'tool', text: `🔧 调用工具: ${name}` };
    }

    if (type === 'tool_result') {
      const isErr = Boolean(obj.is_error || obj.status === 'error');
      const preview =
        typeof obj.output === 'string'
          ? obj.output.slice(0, 120)
          : typeof obj.content === 'string'
            ? obj.content.slice(0, 120)
            : '';
      return {
        kind: isErr ? 'error' : 'result',
        text: isErr
          ? `⛔ 工具执行失败${preview ? `: ${preview}` : ''}`
          : `✓ 工具返回${preview ? `: ${preview.replace(/\s+/gu, ' ')}` : ''}`,
      };
    }

    if (type === 'error' || obj.is_error === true || (Array.isArray(obj.denied_actions) && obj.denied_actions.length > 0)) {
      const msg =
        typeof obj.message === 'string'
          ? obj.message
          : typeof obj.error === 'string'
            ? obj.error
            : Array.isArray(obj.denied_actions)
              ? `权限拦截 (${obj.denied_actions.length} 项)`
              : trimmed.slice(0, 160);
      return { kind: 'error', text: `⛔ ${msg}` };
    }

    if (type === 'result') {
      const dur = typeof obj.duration_ms === 'number' ? ` · ${(obj.duration_ms / 1000).toFixed(1)}s` : '';
      return { kind: 'result', text: `✓ 执行完成${dur}` };
    }

    if (type === 'assistant' || type === 'message' || type === 'text') {
      const content =
        typeof obj.content === 'string'
          ? obj.content
          : typeof obj.text === 'string'
            ? obj.text
            : '';
      if (content.trim()) {
        return {
          kind: 'assistant',
          text: content.replace(/\s+/gu, ' ').slice(0, 180),
        };
      }
    }

    if (type === 'item.completed' && typeof obj.item === 'object' && obj.item) {
      const item = obj.item as Record<string, unknown>;
      const itemType = typeof item.type === 'string' ? item.type : 'item';
      const itemText = typeof item.text === 'string' ? item.text.replace(/\s+/gu, ' ').slice(0, 140) : '';
      return {
        kind: 'result',
        text: `✓ 完成 ${itemType}${itemText ? `: ${itemText}` : ''}`,
      };
    }

    if (obj.event === 'step_update' && typeof obj.step_update === 'object' && obj.step_update) {
      const su = obj.step_update as Record<string, unknown>;
      const idx = su.step_index != null ? `#${su.step_index}` : '';
      const st = typeof su.state === 'string' ? su.state : '';
      const stepType = typeof su.step_type === 'string' ? su.step_type : '';
      return {
        kind: st === 'ERROR' || st === 'FAILED' ? 'error' : 'info',
        text: `▶ 步骤 ${idx} ${stepType || st}${stepType && st ? ` (${st})` : ''}`.trim(),
      };
    }

    if (obj.event === 'result') {
      const res = typeof obj.result === 'object' && obj.result ? (obj.result as Record<string, unknown>) : {};
      const st = typeof res.status === 'string' ? res.status : '';
      const resp = typeof res.response === 'string' ? res.response.replace(/\s+/gu, ' ').slice(0, 140) : '';
      const isErr = st === 'ERROR' || st === 'FAILED';
      return {
        kind: isErr ? 'error' : 'result',
        text: `${isErr ? '⛔ 执行失败' : '✓ 执行完成'}${st && !isErr ? ` (${st})` : ''}${resp ? `: ${resp}` : ''}`,
      };
    }

    return {
      kind: 'info',
      text: type ? `[${type}${subtype ? `/${subtype}` : ''}]` : trimmed.slice(0, 140),
    };
  } catch {
    // Handle backend-truncated NDJSON lines cleanly (live browser acceptance catch!)
    if (trimmed.includes('"event":"step_update"')) {
      const idxM = trimmed.match(/"step_index":(\d+)/u);
      const stM = trimmed.match(/"state":"([^"]+)"/u);
      const typeM = trimmed.match(/"step_type":"([^"]+)"/u);
      return {
        kind: stM?.[1] === 'ERROR' || stM?.[1] === 'FAILED' ? 'error' : 'info',
        text: `▶ 步骤 ${idxM ? `#${idxM[1]}` : ''}${typeM ? ` ${typeM[1]}` : ''}${stM ? ` (${stM[1]})` : ''}`.trim(),
      };
    }
    if (trimmed.includes('"event":"result"')) {
      const stM = trimmed.match(/"status":"([^"]+)"/u);
      const respM = trimmed.match(/"response":"((?:\\.|[^"\\])*)/u);
      const st = stM?.[1] ?? '';
      const resp = respM?.[1] ? respM[1].replace(/\\n/gu, ' ').replace(/\\"/gu, '"').replace(/\s+/gu, ' ').slice(0, 140) : '';
      const isErr = st === 'ERROR' || st === 'FAILED';
      return {
        kind: isErr ? 'error' : 'result',
        text: `${isErr ? '⛔ 执行失败' : '✓ 执行完成'}${st && !isErr ? ` (${st})` : ''}${resp ? `: ${resp}` : ''}`,
      };
    }
    if (trimmed.includes('"type":"item.completed"') || trimmed.includes('"type":"item.started"')) {
      const isDone = trimmed.includes('"type":"item.completed"');
      const itemTypeM = trimmed.match(/"item":\{[^}]*"type":"([^"]+)"/u);
      return {
        kind: isDone ? 'result' : 'tool',
        text: `${isDone ? '✓ 完成' : '🔧 执行'} ${itemTypeM?.[1] ?? 'step'}`,
      };
    }
    return { kind: 'info', text: trimmed.slice(0, 180) };
  }
}
