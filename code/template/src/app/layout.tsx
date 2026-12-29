import type { Metadata, Viewport } from 'next';
import { cookies } from 'next/headers';
import { Montserrat } from 'next/font/google';
import { serviceMetadata, serviceViewport } from '@agent-fabric/core/icons';
import { ServiceShell, type ServiceShellNavItem } from '@agent-fabric/core/next';
import { ServiceDocument } from '@agent-fabric/core/next/document';
import { getCurrentPublicUser } from '@/lib/auth';
import { config } from '@/lib/server';
import './globals.css';

export const dynamic = 'force-dynamic';

const montserrat = Montserrat({
  subsets: ['latin'],
  variable: '--font-montserrat',
  display: 'swap',
});

export const metadata: Metadata = serviceMetadata(config.service, {
  description: 'Agent Fabric service',
});

export const viewport: Viewport = serviceViewport();

const NAV: readonly ServiceShellNavItem[] = [
  { id: 'home', label: 'Home', href: '/', icon: 'home' },
];

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  const user = await cookies().then(getCurrentPublicUser).catch(() => null);

  // Signed out there are no saved preferences to read; asking answers 401 in the browser console.
  // Also omit ServiceShell when signed out so visitors on sign-in see no navigation menu.
  return (
    <ServiceDocument fontClassName={montserrat.variable} preferencesPath={user ? undefined : false}>
      {user ? (
        <ServiceShell
          service={{ slug: config.service, version: config.version }}
          nav={NAV}
          session={user}
        >
          {children}
        </ServiceShell>
      ) : (
        children
      )}
    </ServiceDocument>
  );
}
