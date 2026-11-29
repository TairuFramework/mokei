import {
  type ClientParams,
  type ClientTransport,
  ContextClient,
  type ContextTypes,
  type ElicitHandler,
  type UnknownContextTypes,
} from '@mokei/context-client'
import type { ProtocolVersion } from '@mokei/context-protocol'
import { Disposer } from '@sozai/async'

import type { ContextTool } from './tools.js'

export type HostedContext<T extends ContextTypes = UnknownContextTypes> = {
  client: ContextClient<T>
  disposer: Disposer
  tools: Array<ContextTool>
}

export type CreateHostedContextParams = {
  transport: ClientTransport
  tools?: Array<ContextTool>
  elicit?: ElicitHandler
  /** Declare the Tasks extension on the client. Default `false`. */
  tasks?: boolean
  dispose?: () => void | Promise<void>
  /** Revision the client speaks; `'auto'` (default) probes. Pin to skip the probe round trip. */
  protocolVersion?: ProtocolVersion | 'auto'
  /** Declare the OAuth client credentials extension on the client. Default `false`. */
  oauthClientCredentials?: boolean
  /** Further extensions to declare on the client, as `ContextClient`'s `extensions` option. */
  extensions?: ClientParams['extensions']
}

export function createHostedContext<T extends ContextTypes = UnknownContextTypes>(
  params: CreateHostedContextParams,
): HostedContext<T> {
  // `'auto'`, not the newest: most third-party servers serve `'2025-11-25'` only and reject a
  // `'2026-07-28'` pin with `-32022`.
  const {
    transport,
    tools = [],
    dispose,
    protocolVersion = 'auto',
    elicit,
    tasks,
    oauthClientCredentials,
    extensions,
  } = params
  const client = new ContextClient<T>({
    protocolVersion,
    transport,
    elicit,
    tasks,
    oauthClientCredentials,
    extensions,
  })
  const disposer = new Disposer({
    dispose: async () => {
      // Via the client: `dispose()` runs `_beforeTransportClose` (stops reconnect), which a direct
      // transport dispose would skip.
      await client.dispose()
      await dispose?.()
    },
  })
  return { client, disposer, tools }
}
