/**
 * Next.js instrumentation hook (docs/ARCHITECTURE.md §2.1).
 *
 * Runs advisory-locked migrations once per Node.js process at boot. The
 * Node-only module is loaded through a dynamic import after the runtime guard
 * so Next.js never bundles it for the Edge runtime. A mistyped setting stops the
 * start, and so does HA in production without PostgreSQL and Redis. Migration failures are logged and
 * surfaced through `/api/ready`; the process is not killed so the orchestrator
 * sees a not-ready state instead of a restart loop.
 */

export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME !== 'nodejs') return;
  const { installDrain } = await import('@agent-fabric/core/ops');
  installDrain();
  // Before every module that reads settings, so that one message names all wrong ones.
  const { assertCoreEnv } = await import('@agent-fabric/core/config');
  assertCoreEnv();
  if (process.env.NEXT_PHASE !== 'phase-production-build' && process.env.NODE_ENV === 'production') {
    const { assertTrustProxy } = await import('@agent-fabric/core/auth');
    const { resolveSessionSecret } = await import('./lib/auth');
    const { assertProductionDatabase } = await import('@agent-fabric/core/db');
    assertProductionDatabase();
    assertTrustProxy();
    resolveSessionSecret();
  }
  const { runBoot } = await import('./lib/boot');
  // Keep serving `/api/health` while migrations (and any table conversion) run.
  // `/api/ready` stays 503 until `runBoot` records success.
  void runBoot();
}
