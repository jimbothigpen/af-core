import { describe, expect, it } from 'vitest';
import { defineSettings } from '../../src/config/schema.js';
import { standardSettingsSections, type StandardSettingsSectionsInput } from '../../src/ui/index.js';

const admin = { localEnabled: true, oidcEnabled: false, isAdmin: true };
const exception = { exception: { reason: 'No such feature.', approvedBy: 'operator 2026-12-31' } };
const complete = {
  authentication: admin,
  general: { schema: defineSettings({ title: { type: 'string', default: 'x' } }) },
  preferences: true,
  apiKeys: {},
  providers: true,
  modelRoles: true,
  agents: true,
  mcpServers: true,
  infrastructure: true,
  audit: { unavailable: 'Off' },
} satisfies StandardSettingsSectionsInput;
const parts = Object.keys(complete) as (keyof typeof complete)[];
const allIds = ['general', 'auth', 'preferences', 'api-keys', 'providers', 'models', 'agents', 'mcp-servers', 'infrastructure', 'audit'];
const build = (input: object) => standardSettingsSections(input as StandardSettingsSectionsInput);
const ids = (input: object) => build(input).map((s) => s.id);
const without = (name: string) => Object.fromEntries(Object.entries(complete).filter(([key]) => key !== name));

describe('standardSettingsSections: every standard section is required', () => {
  it('builds every section when every part is passed', () => {
    expect(ids(complete)).toEqual(allIds);
  });

  it.each(parts)('throws, naming the part, when %s is missing', (name) => {
    expect(() => build(without(name))).toThrow(`"${name}" is missing`);
    for (const value of [undefined, null, false]) {
      expect(() => build({ ...complete, [name]: value })).toThrow(`"${name}" is missing`);
    }
  });

  it('checks admin-only parts for users who do not see them', () => {
    const user = { ...complete, authentication: { ...admin, isAdmin: false } };
    expect(ids(user)).toEqual(['auth', 'preferences', 'api-keys', 'mcp-servers']);
    const { infrastructure: _, ...missing } = user;
    expect(() => build(missing)).toThrow('"infrastructure" is missing');
  });

  it.each(parts.filter((name) => name !== 'authentication'))('omits %s only for a named, approved exception', (name) => {
    const sectionIds: Record<string, string> = { apiKeys: 'api-keys', modelRoles: 'models', mcpServers: 'mcp-servers' };
    expect(ids({ ...complete, [name]: exception })).toEqual(allIds.filter((id) => id !== (sectionIds[name] ?? name)));
  });

  it.each([{}, { reason: 'x' }, { approvedBy: 'y' }, { reason: ' ', approvedBy: 'y' }, { reason: 'x', approvedBy: '' }, true])(
    'rejects the incomplete exception %j',
    (value) => {
      expect(() => build({ ...complete, infrastructure: { exception: value } })).toThrow(
        '"infrastructure" exception needs a non-empty reason and approvedBy',
      );
    },
  );

  it('does not let authentication be left out', () => {
    expect(() => build({ ...complete, authentication: exception })).toThrow('"authentication" cannot be left out');
  });

  it('keeps general hidden when the schema has no keys', () => {
    expect(ids({ ...complete, general: { schema: defineSettings({}) } })).toEqual(allIds.slice(1));
  });

  it('keeps unavailable parts as locked sections', () => {
    const section = build({ ...complete, infrastructure: { unavailable: 'Not wired' } }).find((s) => s.id === 'infrastructure');
    expect(section).toMatchObject({ canEdit: false, lockedReason: 'Not wired' });
  });

  it('rejects a missing part at compile time', () => {
    const typed = (): void => {
      standardSettingsSections(complete);
      const { infrastructure: _infrastructure, ...noInfrastructure } = complete;
      // @ts-expect-error infrastructure is required
      standardSettingsSections(noInfrastructure);
      const { agents: _agents, ...noAgents } = complete;
      // @ts-expect-error agents is required
      standardSettingsSections(noAgents);
      // @ts-expect-error an exception names its reason and who approved it
      standardSettingsSections({ ...complete, audit: { exception: { reason: 'x' } } });
      // @ts-expect-error authentication cannot be left out
      standardSettingsSections({ ...complete, authentication: exception });
    };
    expect(typed).toBeTypeOf('function');
  });
});
