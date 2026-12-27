/**
 * `@agent-fabric/core/next/document` — server-safe Next.js App Router
 * root document wrapper (`<html>`, `<body>`, and `ThemeProvider`).
 */

import type { ReactNode } from 'react';
import { ThemeProvider } from '../ui/index.js';

export interface ServiceDocumentProps {
  children: ReactNode;
  /** CSS class name (e.g. `montserrat.variable`) applied to `<html>` for the suite font. */
  fontClassName?: string;
}

/**
 * Canonical root document wrapper for every Agent Fabric service.
 *
 * Renders `<html lang="en">` with `fontClassName`, `<body className="font-sans">`,
 * and `<ThemeProvider>` configured to follow the system theme and persist user choice.
 */
export function ServiceDocument({ children, fontClassName }: ServiceDocumentProps): ReactNode {
  return (
    <html lang="en" className={fontClassName} suppressHydrationWarning>
      <body className="font-sans">
        <ThemeProvider defaultMode="system" darkMode="data-attribute" persist>
          {children}
        </ThemeProvider>
      </body>
    </html>
  );
}
