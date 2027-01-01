import { Children, isValidElement, type ReactNode } from 'react';
import { beforeEach, expect, it, vi } from 'vitest';
import { CodeDiffView } from '../../src/client/components/workbench/CodeDiffView.js';
import { WorkersSettingsPanel } from '../../src/client/components/workbench/WorkersPanel.js';
import { NodesStatusView } from '../../src/client/components/workbench/NodesStatusView.js';
import { performPasskeyStepUp } from '../../src/client/components/workbench/AnywherePanels.js';
import { ApiClientError, rpc, setRpcProjectId } from '../../src/client/lib/rpc-client.js';

vi.mock('react-router', () => ({ useNavigate: () => vi.fn() }));
vi.mock('../../src/client/context/auth-context.js', () => ({ useAuth: () => ({ token: null }) }));
vi.mock('../../src/client/components/workbench/AnywherePanels.js', () => ({
  performPasskeyStepUp: vi.fn(),
}));

// Run the real handlers with controlled RPC responses and mount/unmount boundaries.
const slots: unknown[] = [];
let cursor = 0;
const cleanup: Array<() => void> = [];
function mountEffect(effect: () => void | (() => void)) {
  if (cursor++ in slots) return;
  slots[cursor - 1] = true;
  const dispose = effect();
  if (dispose) cleanup.push(dispose);
}
vi.mock('react', async (original) => ({
  ...(await original<typeof import('react')>()),
  useState(initial: unknown) {
    const slot = cursor++;
    if (!(slot in slots)) slots[slot] = initial;
    return [
      slots[slot],
      (next: unknown) => {
        slots[slot] = typeof next === 'function' ? next(slots[slot]) : next;
      },
    ];
  },
  useRef(initial: unknown) {
    return (slots[cursor++] ??= { current: initial });
  },
  useCallback: (fn: unknown) => fn,
  useEffect: (effect: () => void) => mountEffect(effect),
  useLayoutEffect: (effect: () => void) => mountEffect(effect),
}));

type Control = {
  children?: ReactNode;
  'aria-label'?: string;
  disabled?: boolean;
  onClick?: () => void;
  onChange?: (event: { target: { value: string } }) => void;
};
function findControl(tree: ReactNode, label: string): Control | undefined {
  for (const child of Children.toArray(tree)) {
    if (!isValidElement<Control>(child)) continue;
    if (child.props.children === label || child.props['aria-label'] === label) return child.props;
    const nested = findControl(child.props.children, label);
    if (nested) return nested;
  }
}

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

beforeEach(() => {
  cursor = slots.length = cleanup.length = 0;
  setRpcProjectId('project-a');
  return () => {
    vi.restoreAllMocks();
    setRpcProjectId(null);
  };
});

it.each(['unmount', 'project', 'refresh', 'current'])(
  'finishes a delayed rework only in its original view (%s)',
  async (scenario) => {
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const call = vi.spyOn(rpc, 'call').mockImplementation(async (method) => {
      if (method === 'diff.submitReview') await pending;
      if (method === 'diff.summary') return { files: [], baseSha: 'base', headSha: 'head' };
      return { comments: [{ status: 'draft' }] };
    });
    const onSubmitted = vi.fn(async () => {
      if (scenario === 'refresh') cleanup.forEach((dispose) => dispose());
    });
    const onClose = vi.fn();
    const onNotify = vi.fn();
    const render = () => {
      cursor = 0;
      return CodeDiffView({
        runId: 'a',
        nodes: [{ id: 'n', name: '实现', role: 'coder' }],
        embedded: true,
        decisionVersion: 4,
        hasActiveWorktree: false,
        onNotify,
        onClose,
        onSubmitted,
      });
    };
    render();
    await flush();
    findControl(render(), '提交批注并打回返工')!.onClick!();
    expect(call).toHaveBeenCalledWith(
      'diff.submitReview',
      expect.objectContaining({ runId: 'a', action: 'rework' }),
    );
    if (scenario === 'unmount') cleanup.forEach((dispose) => dispose());
    if (scenario === 'project') setRpcProjectId('project-b');
    release();
    await flush();
    expect(onSubmitted).toHaveBeenCalledTimes(['current', 'refresh'].includes(scenario) ? 1 : 0);
    expect(onNotify).toHaveBeenCalledTimes(scenario === 'current' ? 1 : 0);
    expect(onClose).toHaveBeenCalledTimes(scenario === 'current' ? 1 : 0);
  },
);

it('uses the job project for the initial approval, Passkey challenge and retry in settings', async () => {
  const job = { id: 'job-b', projectId: 'project-b', status: 'queued', targetWorkerId: 'w' };
  let attempts = 0;
  const call = vi.spyOn(rpc, 'callWithOptions').mockImplementation(async (method) => {
    if (method === 'worker.list') return { workers: [] };
    if (method === 'worker.listJobs') return { jobs: [job] };
    if (attempts++ === 0) throw new ApiClientError('FORBIDDEN', 'STEP_UP_REQUIRED');
    return { job };
  });
  vi.mocked(performPasskeyStepUp).mockResolvedValue('test-only');
  const render = () => {
    cursor = 0;
    return WorkersSettingsPanel({ projects: [], onNotify: vi.fn() });
  };
  render();
  await flush();
  const tree = render();
  findControl(tree, 'Passkey 确认执行')!.onClick!();
  await flush();
  expect(performPasskeyStepUp).toHaveBeenCalledWith(
    expect.objectContaining({
      projectId: job.projectId,
      resourceId: job.id,
      action: 'worker.approveCrossBoundary',
    }),
  );
  expect(
    call.mock.calls
      .filter(([path]) => path === 'worker.approveCrossBoundary')
      .map(([, , options]) => options?.projectId),
  ).toEqual(['project-b', 'project-b']);
});

it('keeps an unassigned approval and a revoked worker’s interrupted job actionable', async () => {
  const fields = { projectId: 'project-a', runId: 'r', nodeId: 'n' };
  const jobs = [
    { ...fields, id: 'stopped', status: 'interrupted', assignedWorkerId: 'revoked' },
    { ...fields, id: 'waiting', status: 'queued' },
    { ...fields, id: 'pinned', status: 'queued', targetWorkerId: 'revoked', managedBy: 'engine' },
  ];
  const backup = { id: 'backup', status: 'online', trustZone: 'remote-worker' };
  const call = vi.spyOn(rpc, 'call').mockImplementation(async (method, input) => {
    if (method === 'worker.list') return { workers: [backup] };
    if (method === 'worker.listJobs') {
      const status = (input as { status?: string }).status;
      return { jobs: jobs.filter((job) => job.status === status) };
    }
    if (method === 'worker.routePreview')
      return { decision: { placement: 'worker', worker: backup } };
    return { job: jobs[0] };
  });
  const onChanged = vi.fn();
  const render = () => {
    cursor = 0;
    return NodesStatusView({
      projectId: fields.projectId,
      onNotify: vi.fn(),
      onOpenSettings: vi.fn(),
      onChanged,
    });
  };
  render();
  await flush();
  const tree = render();
  expect(findControl(tree, '选择 waiting 的批准信任域')).toBeDefined();
  expect(findControl(tree, '选择 pinned 的批准节点')).toBeUndefined();
  expect(findControl(tree, '绑定节点不可用，请取消任务后重新派发。')).toBeDefined();
  findControl(tree, '选择 stopped 的目标节点')!.onChange!({ target: { value: backup.id } });
  await flush();
  const resume = findControl(render(), '确认改派并恢复')!;
  expect(resume.disabled).toBe(false);
  resume.onClick!();
  await flush();
  expect(call).toHaveBeenCalledWith('worker.resumeJob', {
    jobId: 'stopped',
    targetWorkerId: 'backup',
  });
  expect(onChanged).toHaveBeenCalledOnce();
});
