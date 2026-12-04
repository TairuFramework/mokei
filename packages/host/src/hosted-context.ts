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
  tasks?: boolean
  dispose?: () => void | Promise<void>
  protocolVersion?: ProtocolVersion | 'auto'
  oauthClientCredentials?: boolean
  extensions?: ClientParams['extensions']
}

export function createHostedContext<T extends ContextTypes = UnknownContextTypes>(
  params: CreateHostedContextParams,
): HostedContext<T> {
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
      await client.dispose()
      await dispose?.()
    },
  })
  return { client, disposer, tools }
}
