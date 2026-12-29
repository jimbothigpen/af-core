/**
 * The service's own runtime settings (Settings > General). Declare a setting
 * once here: `/api/settings`, the panel and the assistant pick it up. Imported
 * by browser code, so keep server-only modules out.
 */

import { defineSettings, outboundSettingsDefinition } from '@agent-fabric/core/config/schema';

export const settingsSchema = defineSettings({
  ...outboundSettingsDefinition,
  'agent.decisions.retentionDays': {
    type: 'int',
    label: 'Decisions retention days',
    default: 90,
    description: 'Days to keep the recorded decisions of the assistant.',
  },
});
