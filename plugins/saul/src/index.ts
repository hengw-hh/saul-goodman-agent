import { definePluginEntry } from 'openclaw/plugin-sdk/core';
import { registerSaulRemember } from './remember.js';

const saulPluginConfigSchema = {
  jsonSchema: {
    type: 'object',
    properties: {
      timezoneOffsetHours: { type: 'integer', minimum: -12, maximum: 14 },
    },
    additionalProperties: false,
  },
} as const;

const entry = definePluginEntry({
  id: 'saul',
  name: 'Saul Goodman client memory',
  description: 'Scoped client memory persistence with owner/group isolation and anti-prompt-injection guards.',
  configSchema: saulPluginConfigSchema,
  register(api) {
    const rawConfig = (api.pluginConfig ?? {}) as { timezoneOffsetHours?: number };
    const timezoneOffsetHours =
      typeof rawConfig.timezoneOffsetHours === 'number' ? rawConfig.timezoneOffsetHours : 8;
    registerSaulRemember(api, { timezoneOffsetHours });
  },
});

export default entry;
