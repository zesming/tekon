import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  readHandoffEvidenceGuarded,
  reconcileBlueprintDraft,
} from '../../src/client/pages/WorkbenchPage.js';
import { reconcileWorkflowDraft } from '../../src/client/components/workbench/SettingsView.js';
import { performPasskeyStepUp } from '../../src/client/components/workbench/AnywherePanels.js';
import { setRpcProjectId, setRpcSessionToken } from '../../src/client/lib/rpc-client.js';

describe('M1b Frontend Isolation & Blueprint State Machine (R6-01, R6-05)', () => {
  afterEach(() => {
    setRpcSessionToken(null);
    setRpcProjectId(null);
    vi.restoreAllMocks();
  });

  it('R6-01: reconciles blueprint draft cleanly across review -> planning -> review without stale Plan A', () => {
    const planA = {
      summary: 'Plan A',
      nodes: [{ id: 'a1', name: 'Old Step A', roleId: 'explorer', expectedDoc: 'a.md', confirmAfter: false }],
    };
    const planB = {
      summary: 'Plan B',
      nodes: [{ id: 'b1', name: 'New Step B', roleId: 'designer', expectedDoc: 'b.md', confirmAfter: true }],
    };

    // 1. Initial review (v1, Plan A)
    const d1 = reconcileBlueprintDraft(null, {
      runId: 'run_1',
      status: 'paused',
      pauseReason: 'blueprint_review',
      blueprintStatus: 'review',
      decisionVersion: 1,
      blueprint: planA,
    });
    expect(d1?.baseVersion).toBe(1);
    expect(d1?.nodes[0]?.name).toBe('Old Step A');

    // 2. User edits draft in review -> background refresh MUST preserve user edits!
    const userEdited = {
      ...d1!,
      nodes: [{ ...d1!.nodes[0]!, name: 'User Edited A' }],
    };
    const d1Bg = reconcileBlueprintDraft(userEdited, {
      runId: 'run_1',
      status: 'paused',
      pauseReason: 'blueprint_review',
      blueprintStatus: 'review',
      decisionVersion: 1,
      blueprint: planA,
    });
    expect(d1Bg?.nodes[0]?.name).toBe('User Edited A');
    expect(d1Bg?.baseVersion).toBe(1);

    // 3. Replan enters `planning` (v2) while DB still carries old Plan A -> MUST clear draft to null!
    const dPlanning = reconcileBlueprintDraft(userEdited, {
      runId: 'run_1',
      status: 'running',
      pauseReason: null,
      blueprintStatus: 'planning',
      decisionVersion: 2,
      blueprint: planA,
    });
    expect(dPlanning).toBeNull();

    // 4. New blueprint B arrives in `review` (v3) -> MUST hydrate Plan B with baseVersion=3!
    const d3 = reconcileBlueprintDraft(dPlanning, {
      runId: 'run_1',
      status: 'paused',
      pauseReason: 'blueprint_review',
      blueprintStatus: 'review',
      decisionVersion: 3,
      blueprint: planB,
    });
    expect(d3?.baseVersion).toBe(3);
    expect(d3?.nodes[0]?.name).toBe('New Step B');
  });

  it('R6-05: aborts performPasskeyStepUp immediately if identity token changes mid-ceremony', async () => {
    setRpcSessionToken('token_A');
    setRpcProjectId('proj_a');

    const sentHeaders: Array<{ path: string; token: string | null }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as { path: string };
        const hdrs = (init?.headers ?? {}) as Record<string, string>;
        sentHeaders.push({ path: body.path, token: hdrs['x-session-token'] ?? null });
        if (body.path === 'device.createStepUpChallenge') {
          return new Response(
            JSON.stringify({ result: { challenge: { id: 'ch_1', challenge: 'AAAA', rpId: 'localhost' } } }),
            { status: 200 },
          );
        }
        if (body.path === 'device.listPasskeys') {
          return new Response(JSON.stringify({ result: { credentials: [] } }), { status: 200 });
        }
        return new Response(JSON.stringify({ result: { stepUpToken: 'su_should_never_happen' } }), {
          status: 200,
        });
      }),
    );

    vi.stubGlobal('window', {
      PublicKeyCredential: function PublicKeyCredential() {},
      atob: (s: string) => Buffer.from(s, 'base64').toString('binary'),
      btoa: (s: string) => Buffer.from(s, 'binary').toString('base64'),
      matchMedia: () => ({ matches: false }),
    });
    vi.stubGlobal('navigator', {
      credentials: {
        get: async () => {
          // Simulate user switching identity to token_B while WebAuthn prompt is open!
          setRpcSessionToken('token_B');
          return {
            id: 'cred_1',
            response: {
              clientDataJSON: new Uint8Array([1, 2, 3]).buffer,
              authenticatorData: new Uint8Array([4, 5, 6]).buffer,
              signature: new Uint8Array([7, 8, 9]).buffer,
            },
          };
        },
      },
    });

    await expect(
      performPasskeyStepUp({
        projectId: 'proj_a',
        action: 'delivery.createPr',
        resourceId: 'run_1',
      }),
    ).rejects.toThrow(/身份或上下文已切换/u);

    // device.verifyStepUp MUST NEVER have been sent under token_B!
    expect(sentHeaders.some((h) => h.path === 'device.verifyStepUp')).toBe(false);
    expect(sentHeaders.every((h) => h.token === 'token_A')).toBe(true);
  });

  it('R7-02: drops in-flight handoff evidence reads when identity, runId, or requestId switches', async () => {
    let currentCtx = { gen: 1, runId: 'run_A', requestId: 'req_1' };
    const startCtx = { ...currentCtx };
    const isStillCurrent = () =>
      currentCtx.gen === startCtx.gen &&
      currentCtx.runId === startCtx.runId &&
      currentCtx.requestId === startCtx.requestId;

    // 1. Stable context succeeds
    const okFiles = await readHandoffEvidenceGuarded(
      [
        {
          name: 'proof.png',
          type: 'image/png',
          size: 4,
          arrayBuffer: async () => new Uint8Array([1, 2, 3, 4]).buffer,
        },
      ],
      isStillCurrent,
      () => undefined,
    );
    expect(okFiles).toHaveLength(1);
    expect(okFiles![0]?.filename).toBe('proof.png');

    // 2. Context switches mid-arrayBuffer() read -> MUST return null (never contaminate Task B!)
    const staleFiles = await readHandoffEvidenceGuarded(
      [
        {
          name: 'secret-from-identity-A.log',
          type: 'text/plain',
          size: 6,
          arrayBuffer: async () => {
            currentCtx = { gen: 2, runId: 'run_B', requestId: 'req_2' };
            return new Uint8Array([65, 66, 67, 68, 69, 70]).buffer;
          },
        },
      ],
      isStillCurrent,
      () => undefined,
    );
    expect(staleFiles).toBeNull();
  });

  it('R8-01: clears stale workflow editor draft when catalog empties or lacks previous identity workflow ID', () => {
    const wfA = {
      id: 'custom-a',
      name: 'Identity A Secret Workflow',
      description: 'Private',
      builtIn: false,
      overridden: false,
      category: 'general' as const,
      nodes: [
        {
          id: 'n1',
          name: 'Step 1',
          role: 'explorer',
          expectedDoc: 'out.md',
          confirmAfter: false,
          contextMode: 'auto' as const,
          executionTarget: 'local' as const,
          requiresCapabilities: [],
          dependencies: [],
          isMergeNode: false,
        },
      ],
    };
    const wfB = { ...wfA, id: 'custom-b', name: 'Identity B Workflow' };

    // 1. Identity A editing custom-a -> hydrated
    expect(reconcileWorkflowDraft([wfA], 'custom-a')?.name).toBe('Identity A Secret Workflow');
    // 2. Switch to Identity B while catalog is cleared / load fails -> MUST be null (not stale A draft!)
    expect(reconcileWorkflowDraft([], 'custom-a')).toBeNull();
    // 3. Identity B loads catalog without A's ID -> MUST be null for 'custom-a'
    expect(reconcileWorkflowDraft([wfB], 'custom-a')).toBeNull();
    // 4. Selecting Identity B's own workflow hydrates cleanly
    expect(reconcileWorkflowDraft([wfB], 'custom-b')?.name).toBe('Identity B Workflow');
  });
});
