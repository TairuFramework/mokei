import { type CreateServerParams, createServer, type HTTPServer } from '@sozai/http-server'
import { type OAuthTokenVerifier, oauthResourcePlugin } from '@teikyo/oauth'

import type { HTTPHandler, HTTPHandlerParams } from './handler.js'
import { MOKEI_MCP, mcpPlugin } from './plugin.js'

export type ServeHTTPParams = HTTPHandlerParams &
  Pick<CreateServerParams, 'graceMs' | 'signal' | 'logger'> & {
    port?: number
    hostname?: string
    path?: string
    auth?: {
      verifier: OAuthTokenVerifier
      resource: string
      authorizationServers: Array<string>
      requiredScopes?: Array<string>
    }
  }

export type ServeHTTPResult = {
  handler: HTTPHandler
  server: HTTPServer
  dispose: () => Promise<void>
}

export async function serveHTTP(params: ServeHTTPParams): Promise<ServeHTTPResult> {
  const {
    port = 3000,
    hostname = '127.0.0.1',
    path = '/mcp',
    auth,
    graceMs,
    signal,
    ...handlerParams
  } = params
  const server = await createServer({
    port,
    hostname,
    graceMs,
    signal,
    logger: params.logger,
    plugins: [
      ...(auth == null ? [] : [oauthResourcePlugin(auth)]),
      mcpPlugin({ ...handlerParams, path, auth: auth && { scopes: auth.requiredScopes } }),
    ],
  })
  await server.listen()
  return { handler: server.use(MOKEI_MCP).handler, server, dispose: () => server.dispose() }
}
