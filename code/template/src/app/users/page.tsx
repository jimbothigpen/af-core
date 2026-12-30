import type { Metadata } from 'next';
import { pageMetadata } from '@agent-fabric/core/icons';
import { AuthGate, UsersView } from '@agent-fabric/core/ui';

export const metadata: Metadata = pageMetadata('Users');

export default function UsersReferencePage() {
  return (
    <AuthGate>
      <UsersView />
    </AuthGate>
  );
}
