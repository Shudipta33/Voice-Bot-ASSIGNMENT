import type { ToolDef } from '../types';

/** The one built-in tool: the current date and time in the configured timezone. */
export function createTimeTool(timezone: string): ToolDef {
  return {
    spec: {
      name: 'get_current_time',
      description: 'Get the current date and time.',
      input_schema: { type: 'object', properties: {} },
    },
    run() {
      const now = new Date();
      return {
        iso_utc: now.toISOString(),
        timezone,
        local: new Intl.DateTimeFormat('en-GB', { dateStyle: 'full', timeStyle: 'short', timeZone: timezone }).format(now),
      };
    },
  };
}
