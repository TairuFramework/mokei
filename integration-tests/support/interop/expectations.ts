import type { Client } from '@modelcontextprotocol/client'
import type { ContextClient } from '@mokei/context-client'
import type { ProtocolVersion } from '@mokei/context-protocol'
import { expect } from 'vitest'

import {
  GREETING_TEXT,
  GREETING_URI,
  greetingMessage,
  MOKEI_RESOURCE_URIS,
  MOKEI_TOOL_NAMES,
  SERVER_NAME,
  SERVER_VERSION,
} from './fixture.ts'

export type CheckMokeiClientOptions = {
  protocolVersion?: ProtocolVersion
  resourceURIs?: ReadonlyArray<string>
  toolNames?: ReadonlyArray<string>
}

export async function checkMokeiClient(
  client: ContextClient,
  options: CheckMokeiClientOptions = {},
): Promise<void> {
  const protocolVersion = options.protocolVersion ?? '2025-11-25'
  const resourceURIs = options.resourceURIs ?? MOKEI_RESOURCE_URIS
  const toolNames = options.toolNames ?? MOKEI_TOOL_NAMES
  if (protocolVersion === '2025-11-25') {
    const initResult = await client.initialize()
    expect(initResult.serverInfo).toMatchObject({ name: SERVER_NAME, version: SERVER_VERSION })
    expect(initResult.protocolVersion).toBe('2025-11-25')
  }

  const { tools } = await client.listTools()
  expect(tools.map((tool) => tool.name).sort()).toEqual([...toolNames].sort())
  const sumTool = tools.find((tool) => tool.name === 'sum')
  expect(sumTool?.outputSchema).toMatchObject({ type: 'object' })

  const echoResult = await client.callTool({ name: 'echo', arguments: { text: 'hello interop' } })
  expect(echoResult.content).toEqual([{ type: 'text', text: 'hello interop' }])

  const sumResult = await client.callTool({ name: 'sum', arguments: { a: 2, b: 3 } })
  expect(sumResult.structuredContent).toEqual({ total: 5 })

  const { prompts } = await client.listPrompts()
  expect(prompts.map((prompt) => prompt.name)).toEqual(['greet'])

  const promptResult = await client.getPrompt({ name: 'greet', arguments: { name: 'Ada' } })
  expect(promptResult.messages).toEqual([
    { role: 'user', content: { type: 'text', text: greetingMessage('Ada') } },
  ])

  const { resources } = await client.listResources()
  expect(resources.map((resource) => resource.uri).sort()).toEqual([...resourceURIs].sort())

  const readResult = await client.readResource({ uri: GREETING_URI })
  expect(readResult.contents).toEqual([
    { uri: GREETING_URI, mimeType: 'text/plain', text: GREETING_TEXT },
  ])
}

export type CheckSDKClientOptions = {
  protocolVersion?: ProtocolVersion
}

export async function checkSDKClient(
  client: Client,
  options: CheckSDKClientOptions = {},
): Promise<void> {
  expect(client.getServerVersion()).toMatchObject({
    name: SERVER_NAME,
    version: SERVER_VERSION,
  })
  expect(client.getNegotiatedProtocolVersion()).toBe(options.protocolVersion ?? '2025-11-25')

  const { tools } = await client.listTools()
  expect(tools.map((tool) => tool.name).sort()).toEqual([...MOKEI_TOOL_NAMES].sort())
  const sumTool = tools.find((tool) => tool.name === 'sum')
  expect(sumTool?.outputSchema).toMatchObject({ type: 'object' })

  const echoResult = await client.callTool({ name: 'echo', arguments: { text: 'hello interop' } })
  expect(echoResult.content).toEqual([{ type: 'text', text: 'hello interop' }])

  const sumResult = await client.callTool({ name: 'sum', arguments: { a: 2, b: 3 } })
  expect(sumResult.structuredContent).toEqual({ total: 5 })

  const { prompts } = await client.listPrompts()
  expect(prompts.map((prompt) => prompt.name)).toEqual(['greet'])

  const promptResult = await client.getPrompt({ name: 'greet', arguments: { name: 'Ada' } })
  expect(promptResult.messages).toEqual([
    { role: 'user', content: { type: 'text', text: greetingMessage('Ada') } },
  ])

  const { resources } = await client.listResources()
  expect(resources.map((resource) => resource.uri).sort()).toEqual([...MOKEI_RESOURCE_URIS].sort())

  const readResult = await client.readResource({ uri: GREETING_URI })
  expect(readResult.contents).toEqual([
    { uri: GREETING_URI, mimeType: 'text/plain', text: GREETING_TEXT },
  ])
}
