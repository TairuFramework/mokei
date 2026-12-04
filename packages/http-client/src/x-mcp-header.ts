import {
  type CollectResult,
  collectHeaderAnnotations,
  type HeaderAnnotation,
  isValidHeaderParamName,
} from '@mokei/context-protocol'

export {
  type CollectResult,
  collectHeaderAnnotations,
  type HeaderAnnotation,
  isValidHeaderParamName,
}

const SENTINEL = /^=\?base64\?.*\?=$/

function needsEncoding(value: string): boolean {
  if (value !== value.trim()) {
    return true
  }
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code < 0x20 || code > 0x7e) {
      return true
    }
  }
  return SENTINEL.test(value)
}

function base64Utf8(value: string): string {
  const bytes = new TextEncoder().encode(value)
  let binary = ''
  for (const byte of bytes) {
    binary += String.fromCharCode(byte)
  }
  return btoa(binary)
}

export function encodeHeaderValue(value: string | number | boolean): string {
  let text: string
  if (typeof value === 'boolean') {
    text = value ? 'true' : 'false'
  } else if (typeof value === 'number') {
    if (!Number.isInteger(value)) {
      throw new Error('x-mcp-header supports integer values only, not arbitrary numbers')
    }
    text = String(value)
  } else {
    text = value
  }
  return needsEncoding(text) ? `=?base64?${base64Utf8(text)}?=` : text
}

export function buildParamHeaders(
  annotations: Array<HeaderAnnotation>,
  args: Record<string, unknown> | undefined,
): Record<string, string> {
  const headers: Record<string, string> = {}
  if (args == null) {
    return headers
  }
  for (const { headerName, path } of annotations) {
    let value: unknown = args
    for (const key of path) {
      if (value == null || typeof value !== 'object') {
        value = undefined
        break
      }
      value = (value as Record<string, unknown>)[key]
    }
    if (value == null) {
      continue
    }
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
      headers[`Mcp-Param-${headerName}`] = encodeHeaderValue(value)
    }
  }
  return headers
}
