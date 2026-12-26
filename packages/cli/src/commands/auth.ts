import { StoredValueUnreadableError } from '@mokei/host-node'
import {
  canonicalResource,
  parseClientCredentialsStoreKey,
  parseTokenStoreKey,
  revokeTokens,
  type StoredTokens,
  type TokenStore,
} from '@mokei/http-client'
import { Command } from 'commander'

import { openTokenStore, type TokenStoreOptions } from '../auth-store.js'
import { addJSONOption, fail, printJSON, renderTable } from '../output.js'

type ListOptions = TokenStoreOptions & { json?: boolean }

type LogoutOptions = TokenStoreOptions & { clientId?: string; revoke: boolean; json?: boolean }

type Grant = 'authorization_code' | 'client_credentials'

type SignIn = {
  grant: Grant
  resource: string
  clientID: string
  scopes: Array<string>
  issuer: string | null
  expiresAt: number | null
  refreshable: boolean
  unreadable?: true
}

const SIGN_IN_COLUMNS = [
  { key: 'resource', label: 'RESOURCE' },
  { key: 'grant', label: 'GRANT' },
  { key: 'clientID', label: 'CLIENT' },
  { key: 'scopes', label: 'SCOPES' },
  { key: 'issuer', label: 'ISSUER' },
  { key: 'expires', label: 'EXPIRES' },
  { key: 'refresh', label: 'REFRESH' },
]

function formatExpiry(expiresAt: number | null): string {
  if (expiresAt == null) return '-'
  const date = new Date(expiresAt * 1000).toISOString()
  return expiresAt * 1000 <= Date.now() ? `${date} (expired)` : date
}

async function readTokens(
  store: TokenStore,
  key: string,
): Promise<StoredTokens | 'unreadable' | undefined> {
  try {
    return await store.get(key)
  } catch (error) {
    if (error instanceof StoredValueUnreadableError) return 'unreadable'
    throw error
  }
}

async function readSignIns(options: TokenStoreOptions): Promise<Array<SignIn & { key: string }>> {
  const store = openTokenStore(options)
  const signIns: Array<SignIn & { key: string }> = []
  for (const key of await store.keys()) {
    const legacy = parseTokenStoreKey(key)
    const clientCredentials = legacy == null ? parseClientCredentialsStoreKey(key) : undefined
    if (legacy == null && clientCredentials == null) continue
    const stored = await readTokens(store, key)
    if (stored == null) continue
    const tokens = stored === 'unreadable' ? undefined : stored
    const unreadable = stored === 'unreadable' ? { unreadable: true as const } : {}
    if (legacy != null) {
      signIns.push({
        key,
        grant: 'authorization_code',
        resource: legacy.resource,
        clientID: legacy.clientID,
        scopes: legacy.scopes,
        issuer: tokens?.issuer ?? null,
        expiresAt: tokens?.expiresAt ?? null,
        refreshable: tokens?.refreshToken != null,
        ...unreadable,
      })
    } else if (clientCredentials != null) {
      signIns.push({
        key,
        grant: 'client_credentials',
        resource: clientCredentials.resource,
        clientID: clientCredentials.clientID,
        scopes: clientCredentials.scopes,
        issuer: clientCredentials.issuer,
        expiresAt: tokens?.expiresAt ?? null,
        refreshable: false,
        ...unreadable,
      })
    }
  }
  return signIns.sort((a, b) => a.resource.localeCompare(b.resource))
}

async function runList(options: ListOptions): Promise<void> {
  try {
    const signIns = (await readSignIns(options)).map(({ key: _key, ...signIn }) => signIn)
    if (options.json) {
      printJSON(signIns)
      return
    }
    if (signIns.length === 0) {
      process.stdout.write('No stored sign-ins\n')
      return
    }
    renderTable(
      SIGN_IN_COLUMNS,
      signIns.map((signIn) => ({
        resource: signIn.resource,
        grant: signIn.grant,
        clientID: signIn.clientID,
        scopes: signIn.scopes.join(' ') || '-',
        issuer: signIn.issuer ?? '-',
        expires: signIn.unreadable ? 'unreadable' : formatExpiry(signIn.expiresAt),
        refresh: signIn.refreshable ? 'yes' : 'no',
      })),
    )
  } catch (error) {
    fail(error)
  }
}

type LogoutOutcome = {
  resource: string
  grant: Grant
  clientID: string
  scopes: Array<string>
  revocation: 'revoked' | 'skipped' | 'unsupported' | 'failed'
  detail?: string
}

async function runLogout(resource: string, options: LogoutOptions): Promise<void> {
  try {
    const canonical = canonicalResource(resource)
    const store = openTokenStore(options)
    const matches = (await readSignIns(options)).filter(
      (signIn) =>
        (signIn.grant === 'client_credentials'
          ? signIn.resource === resource
          : signIn.resource === canonical) &&
        (options.clientId == null || signIn.clientID === options.clientId),
    )
    if (matches.length === 0) {
      const looked = canonical === resource ? resource : `${resource} (canonical ${canonical})`
      throw new Error(
        `No stored sign-in for ${looked}${options.clientId == null ? '' : ` with client ${options.clientId}`}`,
      )
    }
    const outcomes: Array<LogoutOutcome> = []
    for (const signIn of matches) {
      const outcome: LogoutOutcome = {
        resource: signIn.resource,
        clientID: signIn.clientID,
        scopes: signIn.scopes,
        grant: signIn.grant,
        revocation: 'skipped',
      }
      const tokens = await readTokens(store, signIn.key)
      if (signIn.grant === 'client_credentials') {
        outcome.detail = 'client credentials tokens are deleted locally only'
      } else if (tokens === 'unreadable') {
        outcome.detail = 'the stored tokens cannot be read'
      } else if (options.revoke && tokens != null) {
        try {
          const result = await revokeTokens({
            tokens,
            clientID: signIn.clientID,
            resource: signIn.resource,
          })
          if (result.status === 'revoked') {
            outcome.revocation = 'revoked'
            outcome.detail = result.revoked.join(', ')
          } else {
            outcome.revocation = 'unsupported'
            outcome.detail = result.reason
          }
        } catch (error) {
          outcome.revocation = 'failed'
          outcome.detail = error instanceof Error ? error.message : String(error)
        }
      }
      await store.delete(signIn.key)
      outcomes.push(outcome)
    }
    if (options.json) {
      printJSON(outcomes)
    } else {
      for (const outcome of outcomes) {
        const scopes = outcome.scopes.length > 0 ? ` [${outcome.scopes.join(' ')}]` : ''
        const detail = outcome.detail == null ? '' : `: ${outcome.detail}`
        process.stdout.write(
          `Signed out of ${outcome.resource} (${outcome.clientID}${scopes}); revocation ${outcome.revocation}${detail}\n`,
        )
      }
    }
    if (outcomes.some((outcome) => outcome.revocation === 'failed')) process.exitCode = 1
  } catch (error) {
    fail(error)
  }
}

function withStoreOptions(command: Command): Command {
  return command
    .option('--keychain', 'use tokens stored in the OS keychain')
    .option('--tokens <path>', 'use tokens stored in this JSON file')
}

export function createAuthCommand(): Command {
  const auth = new Command('auth').description('List and remove stored OAuth sign-ins')

  const list = auth.command('list').description('List stored sign-ins (never their tokens)')
  addJSONOption(withStoreOptions(list)).action(runList)

  const logout = auth
    .command('logout')
    .description('Revoke (RFC 7009) and delete the stored sign-ins for a resource')
    .argument('<resource>', 'MCP resource URL the sign-in is for')
    .option('--client-id <id>', 'only the sign-in of this OAuth client')
    .option('--no-revoke', 'delete locally without revoking at the authorisation server')
  addJSONOption(withStoreOptions(logout)).action(runLogout)

  return auth
}
