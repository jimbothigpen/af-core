import type { CheckFn } from './exec.js';

export function checkAgentSurfaces(_dir: string): string[] {
  return [];
}

export function agentSurfacesCheck(_dir: string): CheckFn {
  return async () => ({ name: 'agent-surfaces', ok: true, output: '', durationMs: 0 });
}
