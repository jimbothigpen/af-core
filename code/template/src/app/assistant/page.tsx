import { AssistantPage, AuthGate } from '@agent-fabric/core/ui';

export default function Page() {
  return (
    <AuthGate>
      <AssistantPage />
    </AuthGate>
  );
}
