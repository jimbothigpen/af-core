import type { Metadata, Viewport } from 'next';
import { cookies } from 'next/headers';
import { Montserrat } from 'next/font/google';
import { SuiteShell, ThemeProvider, type SuiteUser } from '@agent-fabric/core/ui';
import { getCurrentPublicUser, toSuiteUser } from '@/lib/auth';
import { config } from '@/lib/server';
import './globals.css';

export const dynamic = 'force-dynamic';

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
  { id: 'settings', label: 'Settings', href: '/settings' },
];

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  let user: SuiteUser | null = null;
  try {
    const cookieStore = await cookies();
    user = toSuiteUser(await getCurrentPublicUser(cookieStore));
  } catch {
    user = null;
  }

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
            settingsHref="/settings"
            user={user}
          >
            {children}
          </SuiteShell>
        </ThemeProvider>
      </body>
    </html>
  );
}
