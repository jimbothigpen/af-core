/**
 * `@agent-fabric/core/next/document` — server-safe Next.js App Router
 * root document wrapper (`<html>`, `<body>`, and `ThemeProvider`).
 */

import type { ReactNode } from 'react';
import { ThemeProvider, Toaster } from '../ui/index.js';

export interface ServiceDocumentProps {
  children: ReactNode;
  /** CSS class name (e.g. `montserrat.variable`) applied to `<html>` for the suite font. */
  fontClassName?: string;
  /** Address of the user's preferences, where the theme switch saves; `false` keeps the theme in the browser only. */
  preferencesPath?: string | false;
}

/**
 * Canonical root document wrapper for every Agent Fabric service.
 *
 * Renders `<html lang="en">` with `fontClassName`, `<body className="font-sans">`,
 * and `<ThemeProvider>` configured to follow the system theme and persist user choice,
 * with `<Toaster />` mounted once inside the theme provider.
 */
export function ServiceDocument({ children, fontClassName, preferencesPath = '/api/user/preferences' }: ServiceDocumentProps): ReactNode {
  return (
    <html lang="en" className={fontClassName} suppressHydrationWarning>
      <body className="font-sans">
        <ThemeProvider
          defaultMode="system"
          darkMode="data-attribute"
          persist
          preferencesPath={preferencesPath || undefined}
        >
          {children}
          <Toaster />
        </ThemeProvider>
      </body>
    </html>
  );
}
