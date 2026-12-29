'use client';

import { useEffect, useState } from 'react';
import { AuthGate, DataTable, PageHeader, SearchField, Section, Toolbar, useSearchParam } from '@agent-fabric/core/ui';
import type { LocalUserListItem } from '@agent-fabric/core/ui';

export default function UsersReferencePage() {
  const query = useSearchParam();
  const [users, setUsers] = useState<LocalUserListItem[]>([]);
  const [error, setError] = useState('');

  useEffect(() => {
    const controller = new AbortController();
    void fetch('/api/auth/local-users', { signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error('Unable to load users.');
        return response.json() as Promise<{ items: LocalUserListItem[] }>;
      })
      .then((data) => { if (!controller.signal.aborted) setUsers(data.items); })
      .catch(() => { if (!controller.signal.aborted) setError('Unable to load users.'); });
    return () => controller.abort();
  }, []);

  const rows = users.filter((user) =>
    [user.username, user.displayName, user.email].some((value) => value?.toLowerCase().includes(query.toLowerCase())),
  );

  return (
    <AuthGate>
      <div className="space-y-6">
        <PageHeader title="Users" description="Manage local users and access from the Settings panel." />
        <Section title="Directory">
          <Toolbar>
            <SearchField label="Search users" placeholder="Name or email" resultCount={rows.length} onSearch={() => undefined} />
          </Toolbar>
          {error ? <p role="alert">{error}</p> : null}
          <DataTable
            rows={rows}
            getRowKey={(user) => user.id}
            columns={[
              { key: 'username', header: 'Username' },
              { key: 'displayName', header: 'Name' },
              { key: 'email', header: 'Email' },
            ]}
          />
        </Section>
      </div>
    </AuthGate>
  );
}
