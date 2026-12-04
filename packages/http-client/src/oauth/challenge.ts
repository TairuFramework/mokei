export function parseBearerChallenge(header: string | null): Record<string, string> | null {
  if (header == null) return null
  let index = 0
  const length = header.length

  const skipSpace = (): void => {
    while (index < length && /[ \t]/.test(header[index] as string)) index += 1
  }
  const readToken = (): string => {
    const start = index
    while (index < length && /[!#$%&'*+\-.^_`|~0-9A-Za-z]/.test(header[index] as string)) {
      index += 1
    }
    return header.slice(start, index)
  }
  const readQuoted = (): string | null => {
    index += 1
    let value = ''
    while (index < length) {
      const char = header[index] as string
      if (char === '\\' && index + 1 < length) {
        value += header[index + 1]
        index += 2
      } else if (char === '"') {
        index += 1
        return value
      } else {
        value += char
        index += 1
      }
    }
    return null
  }

  let params: Record<string, string> | null = null
  while (index < length) {
    skipSpace()
    if (header[index] === ',') {
      index += 1
      continue
    }
    const scheme = readToken()
    if (scheme === '') {
      index += 1
      continue
    }
    if (params != null) return params
    const isBearer = scheme.toLowerCase() === 'bearer'
    const current: Record<string, string> = {}
    while (index < length) {
      skipSpace()
      const mark = index
      const name = readToken()
      skipSpace()
      if (name === '' || header[index] !== '=') {
        index = mark
        break
      }
      index += 1
      skipSpace()
      let value: string | null
      if (header[index] === '"') {
        value = readQuoted()
        if (value == null) return isBearer ? current : null
      } else {
        value = readToken()
      }
      const key = name.toLowerCase()
      if (!(key in current)) current[key] = value
      skipSpace()
      if (header[index] === ',') index += 1
    }
    if (isBearer) params = current
  }
  return params
}

export function splitScopes(scope: string | undefined): Array<string> {
  return scope == null ? [] : scope.split(' ').filter((entry) => entry !== '')
}
