import type { Metadata } from 'next';
import { pageMetadata } from '@agent-fabric/core/icons';
import { STANDARD_MODEL_ROLES } from '@agent-fabric/core/ai';
import { notFound } from 'next/navigation';
import { EmptyState, PageHeader, RequestState, Section } from '@agent-fabric/core/ui';
import { ActivityListDemo } from '@/components/activity-list-demo';
import { ModelSettingsGallery } from '@/components/model-settings-gallery';
import { readTemplateEnv } from '@/lib/config';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = pageMetadata('States');

export default function StatesReferencePage() {
  const enabled = readTemplateEnv().AF_TEMPLATE_STATES_PAGE;
  if (!enabled) {
    notFound();
  }

  return (
    <div className="space-y-6">
      <PageHeader
        title="States"
        description="Reference empty, loading, and error states."
      />
      <Section title="Providers and Models">
        <ModelSettingsGallery definitions={STANDARD_MODEL_ROLES} />
      </Section>
      <Section title="Empty">
        <EmptyState title="No items yet" description="Create an item to get started." />
      </Section>
      <Section title="Request states">
        <div className="space-y-3">
          <RequestState loading loadingLabel="Loading items..." />
          <RequestState error="Unable to load items." />
        </div>
      </Section>
      <Section title="Activity list" description="Chronological activity grouped by day.">
        <ActivityListDemo />
      </Section>
    </div>
  );
}
