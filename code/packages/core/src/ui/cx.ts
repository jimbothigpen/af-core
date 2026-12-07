/**
 * Small class-name helper for `@agent-fabric/core/ui`.
 *
 * Joins truthy class strings. Deliberately tiny (no dependency) — the suite
 * does not need Tailwind-merge semantics for its own chrome.
 */
export function cx(...parts: Array<string | false | null | undefined>): string {
  return parts.filter(Boolean).join(' ');
}
