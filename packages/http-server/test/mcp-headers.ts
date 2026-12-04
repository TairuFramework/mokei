import { MCP_NAME_HEADER_SOURCE } from '@mokei/context-protocol'

export function mcpHeaders(
  method: string,
  params: Record<string, unknown> = {},
): Record<string, string> {
  const field = MCP_NAME_HEADER_SOURCE.get(method)
  const name = field == null ? undefined : params[field]
  return { 'Mcp-Method': method, ...(typeof name === 'string' ? { 'Mcp-Name': name } : {}) }
}

export function statelessHeaders(
  method: string,
  params: Record<string, unknown> = {},
): Record<string, string> {
  return { 'MCP-Protocol-Version': '2026-07-28', ...mcpHeaders(method, params) }
}
