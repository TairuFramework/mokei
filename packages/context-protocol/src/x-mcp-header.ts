const TCHAR = /^[A-Za-z0-9!#$%&'*+\-.^_`|~]+$/

const PRIMITIVE_TYPES = new Set(['boolean', 'integer', 'string'])

function isEligibleType(type: unknown): boolean {
  if (typeof type === 'string') {
    return PRIMITIVE_TYPES.has(type)
  }
  if (Array.isArray(type)) {
    const nonNull = type.filter((entry) => entry !== 'null')
    return nonNull.length > 0 && nonNull.every((entry) => PRIMITIVE_TYPES.has(entry as string))
  }
  return false
}

export type HeaderAnnotation = {
  headerName: string
  path: Array<string>
}

export type CollectResult = {
  annotations: Array<HeaderAnnotation>
  valid: boolean
  errors: Array<string>
}

export function isValidHeaderParamName(name: string): boolean {
  return name.length > 0 && TCHAR.test(name)
}

function decodePointerToken(token: string): string {
  return token.replace(/~1/g, '/').replace(/~0/g, '~')
}

function resolveLocalRef(root: unknown, ref: string): unknown {
  if (!ref.startsWith('#/')) {
    return undefined
  }
  const tokens = ref.slice(2).split('/').map(decodePointerToken)
  let node: unknown = root
  for (const token of tokens) {
    if (node == null || typeof node !== 'object') {
      return undefined
    }
    node = (node as Record<string, unknown>)[token]
  }
  return node
}

type WalkParams = {
  schema: unknown
  path: Array<string>
  refStack: Set<string>
  inArray: boolean
}

export function collectHeaderAnnotations(inputSchema: unknown): CollectResult {
  const annotations: Array<HeaderAnnotation> = []
  const errors: Array<string> = []
  const seen = new Set<string>()
  const claimed = new Map<string, string>()
  const pending = new Map<string, string>()
  const root = inputSchema

  const walk = ({ schema, path, refStack, inArray }: WalkParams): void => {
    if (schema == null || typeof schema !== 'object') {
      return
    }
    const node = schema as Record<string, unknown>
    const here = path.join('.') || '<root>'

    if (path.length > 0) {
      const at = path.join('.')

      if (!inArray && node.type !== undefined) {
        const deferredName = pending.get(at)
        if (deferredName !== undefined) {
          pending.delete(at)
          if (!isEligibleType(node.type)) {
            errors.push(
              `x-mcp-header "${deferredName}" at ${at} must annotate boolean/integer/string`,
            )
          }
        }
      }

      const annotation = node['x-mcp-header']
      if (annotation !== undefined) {
        const defers = node.$ref !== undefined && node.type === undefined
        if (inArray) {
          errors.push(`x-mcp-header at ${at} cannot be inside array items (scalar header)`)
        } else if (typeof annotation !== 'string' || !isValidHeaderParamName(annotation)) {
          errors.push(`Invalid x-mcp-header name at ${at}`)
        } else if (!defers && !isEligibleType(node.type)) {
          errors.push(`x-mcp-header "${annotation}" at ${at} must annotate boolean/integer/string`)
        } else if (claimed.get(at) === annotation) {
        } else if (claimed.has(at)) {
          errors.push(`Conflicting x-mcp-header "${claimed.get(at)}" and "${annotation}" at ${at}`)
        } else if (seen.has(annotation.toLowerCase())) {
          errors.push(`Duplicate x-mcp-header "${annotation}" at ${at}`)
        } else {
          seen.add(annotation.toLowerCase())
          claimed.set(at, annotation)
          annotations.push({ headerName: annotation, path })
          if (defers) {
            pending.set(at, annotation)
          }
        }
      }
    }

    const ref = node.$ref
    if (typeof ref === 'string') {
      if (refStack.has(ref)) {
        errors.push(`Circular $ref "${ref}" at ${here}`)
      } else {
        const target = resolveLocalRef(root, ref)
        if (target === undefined) {
          errors.push(`Unresolved $ref "${ref}" at ${here}`)
        } else {
          walk({ schema: target, path, refStack: new Set(refStack).add(ref), inArray })
        }
      }
    }

    for (const key of ['allOf', 'anyOf', 'oneOf'] as const) {
      const branches = node[key]
      if (Array.isArray(branches)) {
        for (const branch of branches) {
          walk({ schema: branch, path, refStack, inArray })
        }
      }
    }

    for (const key of ['prefixItems', 'items'] as const) {
      const sub = node[key]
      if (Array.isArray(sub)) {
        for (const entry of sub) {
          walk({ schema: entry, path, refStack, inArray: true })
        }
      } else if (sub != null && typeof sub === 'object') {
        walk({ schema: sub, path, refStack, inArray: true })
      }
    }

    const properties = node.properties
    if (properties == null || typeof properties !== 'object') {
      return
    }
    for (const [key, rawChild] of Object.entries(properties as Record<string, unknown>)) {
      if (rawChild == null || typeof rawChild !== 'object') {
        continue
      }
      const child = rawChild as Record<string, unknown>
      const childPath = [...path, key]
      walk({ schema: child, path: childPath, refStack, inArray })
    }
  }

  walk({ schema: inputSchema, path: [], refStack: new Set<string>(), inArray: false })
  for (const [at, headerName] of pending) {
    errors.push(`x-mcp-header "${headerName}" at ${at} must annotate boolean/integer/string`)
  }
  const valid = errors.length === 0
  return { annotations: valid ? annotations : [], valid, errors }
}
