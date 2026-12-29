import type { Metadata } from 'next';
import { pageMetadata } from '@agent-fabric/core/icons';
import { AssistantPage, AuthGate } from '@agent-fabric/core/ui';

export const metadata: Metadata = pageMetadata('Assistant');

export default function Page() {
  return (
    <AuthGate>
      <AssistantPage />
    </AuthGate>
  );
}
