import {
  CallToolResultSchema,
  CompleteResultSchema,
  DiscoverResultSchema,
  GetPromptResultSchema,
  ListPromptsResultSchema,
  ListResourcesResultSchema,
  ListResourceTemplatesResultSchema,
  ListToolsResultSchema,
  ReadResourceResultSchema,
  ResultMetaObjectSchema,
} from '@modelcontextprotocol/core'
import {
  CLIENT_CAPABILITIES_META_KEY,
  CLIENT_INFO_META_KEY,
  PROTOCOL_VERSION_META_KEY,
  SERVER_INFO_META_KEY,
} from '@modelcontextprotocol/core/internal'
import type { DiscoverResult } from '@mokei/context-protocol'
import { afterEach, describe, expect, test, vi } from 'vitest'

import { checkMokeiClient } from '../support/interop/expectations.ts'
import {
  GREETING_URI,
  greetingMessage,
  ITEM_TEMPLATE_NAME,
  ITEM_TEMPLATE_URI,
  itemText,
  itemURI,
  SERVER_NAME,
  SERVER_VERSION,
} from '../support/interop/fixture.ts'
import {
  MOKEI_STDIO_SERVER_2026_07_28_PATH,
  MOKEI_STDIO_SERVER_CANCELLATION_PATH,
  type SpawnedMokeiClient,
  spawnMokeiStdioClient,
} from '../support/interop/servers.ts'

const PROTOCOL_VERSION = '2026-07-28'

function expectCacheHints(raw: Record<string, unknown>): void {
  expect.soft(typeof raw.ttlMs).toBe('number')
  expect.soft(['public', 'private']).toContain(raw.cacheScope)
}

function expectResultType(raw: Record<string, unknown>): void {
  expect.soft(raw.resultType).toBe('complete')
}

function requestMeta(message: Record<string, unknown>): Record<string, unknown> {
  const params = message.params as Record<string, unknown> | undefined
  return (params?._meta as Record<string, unknown> | undefined) ?? {}
}

const EXPECTED_REQUEST_META_KEYS = [
  PROTOCOL_VERSION_META_KEY,
  CLIENT_CAPABILITIES_META_KEY,
  CLIENT_INFO_META_KEY,
].sort()

function expectRequestMeta(message: Record<string, unknown>): void {
  const meta = requestMeta(message)
  expect.soft(Object.keys(meta).sort()).toEqual(EXPECTED_REQUEST_META_KEYS)
  expect.soft(meta[PROTOCOL_VERSION_META_KEY]).toBe(PROTOCOL_VERSION)
}

async function runIndependently(label: string, fn: () => Promise<void>): Promise<void> {
  try {
    await fn()
  } catch (error) {
    expect
      .soft(() => {
        throw error
      }, label)
      .not.toThrow()
  }
}

describe('2026-07-28 over stdio, checked against the SDK schemas', () => {
  let spawned: SpawnedMokeiClient | null = null

  afterEach(async () => {
    if (spawned != null) {
      await spawned.dispose()
      spawned = null
    }
  })

  async function callText(client: SpawnedMokeiClient['client'], name: string): Promise<string> {
    const result = await client.callTool({ name, arguments: {} } as never)
    return (result.content[0] as { text: string }).text
  }

  const WaitOptions = { timeout: 30_000, interval: 20 }

  test('a cancelled tool call sends a stamped cancellation the server can place', async () => {
    spawned = await spawnMokeiStdioClient(MOKEI_STDIO_SERVER_CANCELLATION_PATH, PROTOCOL_VERSION)
    const { client, sent } = spawned

    const controller = new AbortController()
    const pending = client.callTool({
      name: 'hang',
      arguments: {},
      signal: controller.signal,
    } as never)
    pending.catch(() => {})

    await vi.waitFor(() => {
      expect(sent.some((message) => message.method === 'tools/call')).toBe(true)
    }, WaitOptions)
    controller.abort()
    await expect(pending).rejects.toThrow()

    const findCancelled = () => sent.find((message) => message.method === 'notifications/cancelled')
    await vi.waitFor(() => {
      expect(findCancelled()).toBeDefined()
    }, WaitOptions)
    const cancellation = findCancelled()
    expect(requestMeta(cancellation as Record<string, unknown>)[PROTOCOL_VERSION_META_KEY]).toBe(
      PROTOCOL_VERSION,
    )
    expect(Object.keys(requestMeta(cancellation as Record<string, unknown>))).toEqual([
      PROTOCOL_VERSION_META_KEY,
    ])

    expect(await callText(client, 'started')).toBe('true')

    await vi.waitFor(async () => {
      expect(await callText(client, 'aborted')).toBe('true')
    }, WaitOptions)
  })

  test('mokei client against the mokei server', async () => {
    spawned = await spawnMokeiStdioClient(MOKEI_STDIO_SERVER_2026_07_28_PATH, PROTOCOL_VERSION)
    const { client, sent } = spawned

    await runIndependently('shared tool/prompt/resource assertions (checkMokeiClient)', () =>
      checkMokeiClient(client, { protocolVersion: PROTOCOL_VERSION }),
    )

    let discovered: DiscoverResult | undefined

    await runIndependently('server/discover', async () => {
      discovered = await client.discover()
      const discoverParsed = DiscoverResultSchema.parse(discovered)
      expect.soft(discoverParsed.supportedVersions).toContain(PROTOCOL_VERSION)
      expect.soft(discoverParsed.capabilities).toEqual({
        logging: {},
        completions: {},
        prompts: { listChanged: true },
        resources: { listChanged: true },
        tools: { listChanged: true },
      })
      expectResultType(discoverParsed)
      expectCacheHints(discoverParsed)

      const metaParsed = ResultMetaObjectSchema.parse(discovered._meta ?? {})
      expect.soft(metaParsed[SERVER_INFO_META_KEY]).toMatchObject({
        name: SERVER_NAME,
        version: SERVER_VERSION,
      })
      expect
        .soft((discovered._meta as Record<string, unknown> | undefined)?.[SERVER_INFO_META_KEY])
        .toMatchObject({ name: SERVER_NAME, version: SERVER_VERSION })
    })

    await runIndependently('tools/list', async () => {
      const toolsResult = await client.listTools()
      const toolsRaw = toolsResult as unknown as Record<string, unknown>
      const toolsParsed = ListToolsResultSchema.parse(toolsResult)
      expect.soft(toolsParsed.tools.map((tool) => tool.name).sort()).toEqual(['echo', 'sum'])
      expectResultType(toolsRaw)
      expectCacheHints(toolsRaw)
    })

    await runIndependently('prompts/list', async () => {
      const promptsResult = await client.listPrompts()
      const promptsRaw = promptsResult as unknown as Record<string, unknown>
      const promptsParsed = ListPromptsResultSchema.parse(promptsResult)
      expect.soft(promptsParsed.prompts.map((prompt) => prompt.name)).toEqual(['greet'])
      expectResultType(promptsRaw)
      expectCacheHints(promptsRaw)
    })

    await runIndependently('resources/list', async () => {
      const resourcesResult = await client.listResources()
      const resourcesRaw = resourcesResult as unknown as Record<string, unknown>
      const resourcesParsed = ListResourcesResultSchema.parse(resourcesResult)
      expect.soft(resourcesParsed.resources.map((resource) => resource.uri)).toEqual([GREETING_URI])
      expectResultType(resourcesRaw)
      expectCacheHints(resourcesRaw)
    })

    await runIndependently('resources/templates/list', async () => {
      const templatesResult = await client.listResourceTemplates()
      const templatesRaw = templatesResult as unknown as Record<string, unknown>
      const templatesParsed = ListResourceTemplatesResultSchema.parse(templatesResult)
      expect
        .soft(templatesParsed.resourceTemplates)
        .toEqual([
          expect.objectContaining({ uriTemplate: ITEM_TEMPLATE_URI, name: ITEM_TEMPLATE_NAME }),
        ])
      expectResultType(templatesRaw)
      expectCacheHints(templatesRaw)
    })

    await runIndependently('resources/read', async () => {
      const itemID = '42'
      const readResult = await client.readResource({ uri: itemURI(itemID) })
      const readRaw = readResult as unknown as Record<string, unknown>
      const readParsed = ReadResourceResultSchema.parse(readResult)
      expect
        .soft(readParsed.contents)
        .toEqual([{ uri: itemURI(itemID), mimeType: 'text/plain', text: itemText(itemID) }])
      expectResultType(readRaw)
      expectCacheHints(readRaw)
    })

    await runIndependently('tools/call', async () => {
      const callResult = await client.callTool({ name: 'echo', arguments: { text: 'hi' } })
      const callRaw = callResult as unknown as Record<string, unknown>
      const callParsed = CallToolResultSchema.parse(callResult)
      expect.soft(callParsed.content).toEqual([{ type: 'text', text: 'hi' }])
      expectResultType(callRaw)
      expect.soft(callRaw.ttlMs).toBeUndefined()
      expect.soft(callRaw.cacheScope).toBeUndefined()
    })

    await runIndependently('prompts/get', async () => {
      const promptResult = await client.getPrompt({ name: 'greet', arguments: { name: 'Ada' } })
      const promptRaw = promptResult as unknown as Record<string, unknown>
      const promptParsed = GetPromptResultSchema.parse(promptResult)
      expect
        .soft(promptParsed.messages)
        .toEqual([{ role: 'user', content: { type: 'text', text: greetingMessage('Ada') } }])
      expectResultType(promptRaw)
      expect.soft(promptRaw.ttlMs).toBeUndefined()
      expect.soft(promptRaw.cacheScope).toBeUndefined()
    })

    await runIndependently('completion/complete', async () => {
      const completeResult = await client.complete({
        ref: { type: 'ref/prompt', name: 'greet' },
        argument: { name: 'name', value: 'A' },
      })
      const completeRaw = completeResult as unknown as Record<string, unknown>
      const completeParsed = CompleteResultSchema.parse(completeResult)
      expect.soft(completeParsed.completion.values.sort()).toEqual(['Ada', 'Alan'])
      expectResultType(completeRaw)
      expect.soft(completeRaw.ttlMs).toBeUndefined()
      expect.soft(completeRaw.cacheScope).toBeUndefined()
    })

    await runIndependently('_meta key names and protocolVersion value', async () => {
      const requestMethods = new Set([
        'server/discover',
        'tools/list',
        'prompts/list',
        'resources/list',
        'resources/templates/list',
        'resources/read',
        'tools/call',
        'prompts/get',
        'completion/complete',
      ])
      const sentMethods = new Set(sent.map((message) => message.method))
      const missingMethods = [...requestMethods].filter((method) => !sentMethods.has(method))
      expect.soft(missingMethods).toEqual([])

      for (const message of sent) {
        if (typeof message.method === 'string' && requestMethods.has(message.method)) {
          expectRequestMeta(message)
        }
      }
    })
  })
})
