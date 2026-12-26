/**
 * Next.js instrumentation hook (docs/ARCHITECTURE.md §2.1).
 *
 * Runs advisory-locked migrations once per Node.js process at boot. The
 * Node-only module is loaded through a dynamic import after the runtime guard
 * so Next.js never bundles it for the Edge runtime. Failures are logged and
 * surfaced through `/api/ready`; the process is not killed so the orchestrator
 * sees a not-ready state instead of a restart loop.
 */

export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME !== 'nodejs') return;
  if (process.env.NEXT_PHASE !== 'phase-production-build' && process.env.NODE_ENV === 'production') {
    const { assertTrustProxy } = await import('@agent-fabric/core/auth');
    const { resolveSessionSecret } = await import('./lib/auth');
    assertTrustProxy();
    resolveSessionSecret();
  }
  const { runBoot } = await import('./lib/boot');
  await runBoot();
}
