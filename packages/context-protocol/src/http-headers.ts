export const MCP_NAME_HEADER_SOURCE: ReadonlyMap<string, string> = new Map([
  ['tools/call', 'name'],
  ['prompts/get', 'name'],
  ['resources/read', 'uri'],
  ['skills/get', 'uri'],
  ['resources/directory/read', 'uri'],
  ['tasks/get', 'taskId'],
  ['tasks/update', 'taskId'],
  ['tasks/cancel', 'taskId'],
  ['events/poll', 'name'],
  ['events/stream', 'name'],
])
