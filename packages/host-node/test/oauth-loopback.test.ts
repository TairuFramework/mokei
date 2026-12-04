import { expect, test } from 'vitest'

import { browserOpenCommand, createLoopbackAuthorizationHandler } from '../src/oauth/loopback.js'

test('captures code+state from the loopback redirect', async () => {
  const handler = createLoopbackAuthorizationHandler({
    openBrowser: async (authURL) => {
      const url = new URL(authURL)
      const redirect = new URL(url.searchParams.get('redirect_uri') as string)
      redirect.searchParams.set('code', 'the-code')
      redirect.searchParams.set('state', url.searchParams.get('state') as string)
      await fetch(redirect.toString())
    },
  })

  const state = 'st-123'
  const result = await handler.authorize({
    state,
    buildAuthorizationURL: (redirectURI) => {
      const u = new URL('https://as.example.com/authorize')
      u.searchParams.set('redirect_uri', redirectURI)
      u.searchParams.set('state', state)
      return u.toString()
    },
  })
  expect(result.code).toBe('the-code')
  expect(result.state).toBe(state)
  expect(result.redirectURI).toMatch(/^http:\/\/127\.0\.0\.1:\d+\//)
})

test('rejects on OAuth error response', async () => {
  const handler = createLoopbackAuthorizationHandler({
    openBrowser: async (authURL) => {
      const redirect = new URL(new URL(authURL).searchParams.get('redirect_uri') as string)
      redirect.searchParams.set('error', 'access_denied')
      await fetch(redirect.toString())
    },
  })
  await expect(
    handler.authorize({
      state: 's',
      buildAuthorizationURL: (r) =>
        `https://as.example.com/authorize?redirect_uri=${encodeURIComponent(r)}`,
    }),
  ).rejects.toThrow(/access_denied/)
})

test('an already-aborted signal rejects immediately without opening the browser', async () => {
  let openBrowserCalls = 0
  const handler = createLoopbackAuthorizationHandler({
    openBrowser: async () => {
      openBrowserCalls += 1
    },
  })
  const listeningServers = (): number =>
    (process as unknown as { _getActiveHandles(): Array<unknown> })
      ._getActiveHandles()
      .filter(
        (h): h is { listening?: boolean } => (h as { listening?: boolean }).listening === true,
      ).length
  const before = listeningServers()
  const controller = new AbortController()
  controller.abort(new Error('cancelled by caller'))
  await expect(
    handler.authorize({
      state: 's',
      signal: controller.signal,
      buildAuthorizationURL: (r) =>
        `https://as.example.com/authorize?redirect_uri=${encodeURIComponent(r)}`,
    }),
  ).rejects.toThrow(/cancelled by caller/)
  await new Promise((resolve) => setTimeout(resolve, 10))
  expect(openBrowserCalls).toBe(0)
  expect(listeningServers()).toBe(before)
})

test('a signal aborted mid-flight rejects the in-progress authorization', async () => {
  const controller = new AbortController()
  const handler = createLoopbackAuthorizationHandler({
    openBrowser: async () => {
      controller.abort(new Error('user cancelled'))
    },
  })
  await expect(
    handler.authorize({
      state: 's',
      signal: controller.signal,
      buildAuthorizationURL: (r) =>
        `https://as.example.com/authorize?redirect_uri=${encodeURIComponent(r)}`,
    }),
  ).rejects.toThrow(/user cancelled/)
})

test('browserOpenCommand: win32 uses rundll32 FileProtocolHandler with the URL as one arg (not cmd.exe)', () => {
  const url = 'https://as.example/auth?a=1&b=2&state=x'
  expect(browserOpenCommand('win32', url)).toEqual({
    command: 'rundll32.exe',
    args: ['url.dll,FileProtocolHandler', url],
  })
})

test('browserOpenCommand: darwin uses open', () => {
  const url = 'https://as.example/auth?a=1&b=2'
  expect(browserOpenCommand('darwin', url)).toEqual({ command: 'open', args: [url] })
})

test('browserOpenCommand: linux (and other platforms) use xdg-open', () => {
  const url = 'https://as.example/auth?a=1&b=2'
  expect(browserOpenCommand('linux', url)).toEqual({ command: 'xdg-open', args: [url] })
})
