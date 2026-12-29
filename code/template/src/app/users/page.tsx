import type { Metadata } from 'next';
import { pageMetadata } from '@agent-fabric/core/icons';
import { AuthGate } from '@agent-fabric/core/ui';
import { UsersView } from '@/components/users-view';

export const metadata: Metadata = pageMetadata('Users');

export default function UsersReferencePage() {
  return (
    <AuthGate>
      <UsersView />
    </AuthGate>
  );
}
