/**
 * `@agent-fabric/core/next/document` — server-safe Next.js App Router
 * root document wrapper (`<html>`, `<body>`, and `ThemeProvider`).
 */

import type { ReactNode } from 'react';
import { ThemeProvider, Toaster } from '../ui/index.js';

export interface ServiceDocumentProps {
  children: ReactNode;
  /** @deprecated `styles.css` supplies the suite font; `af-verify` fails a service that passes this. */
  fontClassName?: string;
  /** Address of the user's preferences, where the theme switch saves; `false` keeps the theme in the browser only. */
  preferencesPath?: string | false;
}

/**
 * Canonical root document wrapper for every Agent Fabric service.
 *
 * Renders `<html lang="en">` with `fontClassName`, `<body className="font-sans">`,
 * `<ThemeProvider>` configured to follow the system theme and persist user choice,
 * and the `<Toaster />` that shows `toast()` notifications.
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
