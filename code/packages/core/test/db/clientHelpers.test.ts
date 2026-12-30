import { describe, expect, it, vi } from 'vitest';
import { borrowDbClient, createDbClient, findSslAddressParams, type DbClient } from '../../src/db/index.js';

describe('findSslAddressParams', () => {
  it('names the SSL parameters of a URL, case-insensitively and once each', () => {
    expect(findSslAddressParams('postgres://u@h/db?SSLMode=require&sslrootcert=%2Fca&sslmode=disable')).toEqual([
      'sslmode',
      'sslrootcert',
    ]);
  });

  it('reads a libpq key=value string', () => {
    expect(findSslAddressParams('host=localhost sslmode=disable')).toEqual(['sslmode']);
  });

  it('returns nothing for an address without SSL parameters', () => {
    expect(findSslAddressParams('postgres://u:sslmode@h/sslmode?application_name=ssl')).toEqual([]);
  });
});

describe('borrowDbClient', () => {
  it('keeps the shared client open when the borrower closes it', async () => {
    const owner = await createDbClient({ backend: 'sqlite', sqlitePath: ':memory:', env: {} });
    if (owner.backend !== 'sqlite') throw new Error('expected sqlite');
    const borrowed = borrowDbClient(owner);
    expect(borrowed.db).toBe(owner.db);
    expect(borrowed.sqlite).toBe(owner.sqlite);
    borrowed.close();
    expect(owner.sqlite.open).toBe(true);
    owner.close();
    expect(owner.sqlite.open).toBe(false);
  });

  it('returns a PostgreSQL close that resolves without ending the pool', async () => {
    const close = vi.fn(async () => {});
    const owner = { backend: 'postgres', close } as unknown as DbClient;
    await expect(borrowDbClient(owner).close()).resolves.toBeUndefined();
    expect(close).not.toHaveBeenCalled();
  });
});
