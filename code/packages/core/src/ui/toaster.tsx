/**
 * Suite toast host for `@agent-fabric/core/ui`, wrapping `sonner` so toasts
 * follow `ThemeProvider` when mounted inside `ServiceDocument`.
 */

'use client';

import { useContext } from 'react';
import { Toaster as SonnerToaster, toast, type ToasterProps } from 'sonner';
import { ThemeContext } from './theme-provider.js';

export { toast };
export type { ToasterProps };

/**
 * Suite toast notification host, synced with `ThemeProvider` when present.
 * Mounted once by `ServiceDocument`.
 */
export function Toaster({ theme, ...props }: ToasterProps) {
  const themeCtx = useContext(ThemeContext);
  const resolvedTheme = theme ?? themeCtx?.resolved ?? 'system';
  return <SonnerToaster theme={resolvedTheme} {...props} />;
}
