import type { RequestID } from '@mokei/context-protocol'

import type { TaskOwner } from './task-store.js'

export type RequestAuth = TaskOwner & {
  expiresAt?: number
  claims?: Readonly<Record<string, unknown>>
}

export type ServerAuth = TaskOwner & {
  expiresAt?: number
  claims?: Readonly<Record<string, unknown>>
  raw?: unknown
}

export type ResolveAuth = (requestID: RequestID) => ServerAuth | undefined

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

export function toRequestAuth(auth: ServerAuth | undefined): RequestAuth | undefined {
  if (auth == null) return undefined
  const claims = auth.claims ?? (isPlainObject(auth.raw) ? auth.raw : undefined)
  return Object.freeze({
    ...(auth.issuer == null ? {} : { issuer: auth.issuer }),
    subject: auth.subject,
    scopes: Object.freeze([...auth.scopes]) as Array<string>,
    ...(auth.expiresAt == null ? {} : { expiresAt: auth.expiresAt }),
    ...(claims == null ? {} : { claims: Object.freeze({ ...claims }) }),
  })
}

export function toTaskOwner(auth: RequestAuth | undefined): TaskOwner | undefined {
  if (auth == null) return undefined
  return {
    ...(auth.issuer == null ? {} : { issuer: auth.issuer }),
    subject: auth.subject,
    scopes: [...auth.scopes],
  }
}

export function missingScopes(
  required: ReadonlyArray<string>,
  granted: ReadonlyArray<string>,
): Array<string> {
  const held = new Set(granted)
  return [...new Set(required)].filter((scope) => !held.has(scope))
}

export const INSUFFICIENT_SCOPE = 'insufficient_scope'

export const SCOPES_META_KEY = 'dev.mokei/scopes'

export function withScopesMeta<T extends object>(
  info: T,
  scopes: ReadonlyArray<string> | undefined,
): T {
  if (scopes == null || scopes.length === 0) return info
  const meta = (info as { _meta?: unknown })._meta
  return {
    ...info,
    _meta: {
      ...(meta != null && typeof meta === 'object' ? meta : {}),
      [SCOPES_META_KEY]: [...scopes],
    },
  }
}
