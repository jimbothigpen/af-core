import { PageHeader, Section } from '@agent-fabric/core/ui';

export const dynamic = 'force-dynamic';

export default function UsersReferencePage() {
  return (
    <div className="space-y-6">
      <PageHeader
        title="Users"
        description="Reference users view for Suite Chrome layout verification."
      />
      <Section title="Directory">
        <p className="text-sm text-af-dark-300 dark:text-af-light-300">
          Manage local users and access from the Settings panel.
        </p>
      </Section>
    </div>
  );
}
