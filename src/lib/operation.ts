import { AsyncLocalStorage } from 'node:async_hooks';
import { BlackboardError, toBlackboardError } from './errors.js';

export interface Observation {
  source: string;
  code: string;
  checkedAt: string;
}

export const operation = new AsyncLocalStorage<{ signal?: AbortSignal; issues: Observation[] }>();

export function note(source: string, error: unknown) {
  const issues = operation.getStore()?.issues;
  const code = typeof error === 'string' && /^[A-Z][A-Z_0-9]{1,48}$/.test(error) ? error : toBlackboardError(error).code;
  if (issues && !issues.some((i) => i.source === source && i.code === code)) {
    issues.push({ source, code, checkedAt: new Date().toISOString() });
  }
  return code;
}

export function checkSignal(signal = operation.getStore()?.signal) {
  if (signal?.aborted) throw new BlackboardError('CANCELLED', 'Request cancelled by the client.');
}
