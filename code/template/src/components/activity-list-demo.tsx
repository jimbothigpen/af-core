'use client';

import { ActivityList, type ActivityPage } from '@agent-fabric/core/ui';

const DEMO_PAGES: Record<string, ActivityPage> = {
  initial: {
    entries: [
      {
        id: 'act-1',
        time: '2026-12-28T00:15:00.000Z',
        actor: 'alice@example.com',
        title: 'Published architecture notes',
        kind: 'publish',
        text: 'Updated section 2.8 with the shared activity feed.',
        link: { href: '/states', label: 'View page' },
        actions: [{ label: 'Acknowledge', onClick: () => undefined }],
      },
      {
        id: 'act-2',
        time: '2026-12-27T23:45:00.000Z',
        actor: 'sync-worker',
        title: 'Index refresh failed',
        kind: 'sync',
        text: 'Timed out waiting for upstream replica.',
        actions: [
          {
            label: 'Retry sync',
            variant: 'danger',
            onClick: async () => {
              throw new Error('Upstream replica is still unreachable');
            },
          },
        ],
      },
    ],
    nextCursor: 'page-2',
  },
  'page-2': {
    entries: [
      {
        id: 'act-3',
        time: '2026-12-27T19:20:00.000Z',
        actor: 'bob@example.com',
        title: 'Created memory collection',
        kind: 'create',
      },
    ],
    nextCursor: null,
  },
};

export function ActivityListDemo() {
  return (
    <ActivityList
      load={async (cursor) => DEMO_PAGES[cursor ?? 'initial'] ?? { entries: [], nextCursor: null }}
    />
  );
}
