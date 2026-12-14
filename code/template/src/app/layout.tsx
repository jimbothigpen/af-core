import type { Metadata, Viewport } from 'next';
import { Montserrat } from 'next/font/google';
import { SuiteShell, ThemeProvider } from '@agent-fabric/core/ui';
import { config } from '@/lib/server';
import './globals.css';

const montserrat = Montserrat({
  subsets: ['latin'],
  variable: '--font-montserrat',
  display: 'swap',
});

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
    <html lang="en" className={montserrat.variable} suppressHydrationWarning>
      <body className="font-sans">
        <ThemeProvider>
          <SuiteShell
            service={{
              slug: config.service,
              name: config.service,
              version: config.version,
            }}
            nav={NAV}
            activeId="home"
            user={null}
          >
            {children}
          </SuiteShell>
        </ThemeProvider>
      </body>
    </html>
  );
}
