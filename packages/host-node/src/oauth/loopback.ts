import { randomBytes } from 'node:crypto'
import { createServer } from 'node:http'
import type { AuthorizationHandler } from '@mokei/http-client'
import spawn from 'nano-spawn'

export function browserOpenCommand(
  platform: NodeJS.Platform,
  url: string,
): { command: string; args: Array<string> } {
  if (platform === 'darwin') {
    return { command: 'open', args: [url] }
  }
  if (platform === 'win32') {
    return { command: 'rundll32.exe', args: ['url.dll,FileProtocolHandler', url] }
  }
  return { command: 'xdg-open', args: [url] }
}

async function defaultOpenBrowser(url: string): Promise<void> {
  const { command, args } = browserOpenCommand(process.platform, url)
  await spawn(command, args)
}

export type LoopbackAuthorizationHandlerOptions = {
  timeoutMs?: number
  openBrowser?: (url: string) => Promise<void>
}

export function createLoopbackAuthorizationHandler(
  options: LoopbackAuthorizationHandlerOptions = {},
): AuthorizationHandler {
  const timeoutMs = options.timeoutMs ?? 300_000
  const openBrowser = options.openBrowser ?? defaultOpenBrowser

  return {
    authorize({ buildAuthorizationURL, state, signal }) {
      return new Promise((resolve, reject) => {
        const path = `/cb/${randomBytes(8).toString('hex')}`
        let redirectURI = ''
        let settled = false

        const server = createServer((req, res) => {
          const url = new URL(req.url ?? '/', 'http://127.0.0.1')
          if (url.pathname !== path) {
            res.writeHead(404).end()
            return
          }

          const error = url.searchParams.get('error')
          const code = url.searchParams.get('code')
          const returnedState = url.searchParams.get('state')

          res.writeHead(error ? 400 : 200, { 'Content-Type': 'text/html' })
          res.end(
            `<html><body>${
              error
                ? 'Authorization failed. You may close this window.'
                : 'Authorization complete. You may close this window.'
            }</body></html>`,
          )

          if (error) {
            settle(() => reject(new Error(`OAuth error: ${error}`)))
          } else if (code && returnedState != null && returnedState === state) {
            settle(() => resolve({ code, state: returnedState, redirectURI }))
          } else if (returnedState != null && returnedState !== state) {
            settle(() => reject(new Error('Loopback callback state mismatch')))
          } else {
            settle(() => reject(new Error('Loopback callback missing code or state')))
          }
        })

        const timer = setTimeout(() => {
          settle(() => reject(new Error('Authorization timed out')))
        }, timeoutMs)

        function settle(run: () => void): void {
          if (settled) {
            return
          }
          settled = true
          clearTimeout(timer)
          signal?.removeEventListener('abort', onAbort)
          server.close()
          run()
        }

        function onAbort(): void {
          settle(() => reject(signal?.reason ?? new Error('aborted')))
        }

        if (signal != null) {
          if (signal.aborted) {
            onAbort()
          } else {
            signal.addEventListener('abort', onAbort, { once: true })
          }
        }

        server.on('error', (err) => {
          settle(() => reject(err))
        })

        if (settled) {
          return
        }

        server.listen(0, '127.0.0.1', () => {
          if (settled) {
            server.close()
            return
          }
          const addr = server.address()
          if (addr == null || typeof addr === 'string') {
            settle(() => reject(new Error('Failed to bind loopback server')))
            return
          }

          redirectURI = `http://127.0.0.1:${addr.port}${path}`
          openBrowser(buildAuthorizationURL(redirectURI)).catch((err: unknown) => {
            settle(() => reject(err instanceof Error ? err : new Error(String(err))))
          })
        })
      })
    },
  }
}
