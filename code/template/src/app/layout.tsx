import type { Metadata, Viewport } from 'next';
import { AppShell, ThemeProvider } from '@agent-fabric/core/ui';
import { config } from '@/lib/server';
import './globals.css';

export const metadata: Metadata = {
  title: config.service,
  description: 'Agent Fabric service',
  icons: { icon: '/icon.svg' },
};

export const viewport: Viewport = { themeColor: '#0a0a0a' };

const NAV = [
  { id: 'home', label: 'Home', href: '/' },
  { id: 'assistant', label: 'Assistant', href: '/assistant' },
];

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" suppressHydrationWarning>
      <body>
        <ThemeProvider>
          <AppShell items={NAV} activeId="home" header={config.service}>
            {children}
          </AppShell>
        </ThemeProvider>
      </body>
    </html>
  );
}
