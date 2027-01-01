import type { ProcedureName, RpcProcedureMap } from '../../shared/rpc-contract.js';
import { ApiClientError, getRpcSessionToken, rpc } from './rpc-client.js';
import { performPasskeyStepUp } from '../components/workbench/AnywherePanels.js';

export async function callWithStepUp<P extends ProcedureName>(
  procedure: P,
  input: RpcProcedureMap[P]['input'],
  options: {
    action: string;
    resourceId: string;
    projectId: string;
    expectedToken?: string | null;
    isStale?: () => boolean;
  },
): Promise<RpcProcedureMap[P]['output']> {
  const pinnedToken = options.expectedToken !== undefined
    ? options.expectedToken
    : getRpcSessionToken();
  const request = (stepUpToken?: string) => rpc.callWithOptions(procedure, input, {
    token: pinnedToken,
    projectId: options.projectId,
    ...(stepUpToken ? { stepUpToken } : {}),
  });
  try {
    return await request();
  } catch (err) {
    if (!(err instanceof ApiClientError) || !err.message.includes('STEP_UP_REQUIRED')) throw err;
    const stepUpToken = await performPasskeyStepUp({
      projectId: options.projectId,
      action: options.action,
      resourceId: options.resourceId,
      expectedToken: pinnedToken,
      isStale: options.isStale,
    });
    if (options.isStale?.() || getRpcSessionToken() !== pinnedToken) {
      throw new Error('身份或项目已切换，二次强认证操作已取消。');
    }
    return request(stepUpToken);
  }
}
