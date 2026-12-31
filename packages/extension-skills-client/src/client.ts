import {
  type ContextClient,
  type ContextTypes,
  ExtensionNotDeclaredError,
  type ListParams,
  listPaged,
  type PagedResult,
  type RequestOptions,
  requireClientExtension,
  splitRequestOptions,
} from '@mokei/context-client'
import type {
  GetSkillResult,
  ListSkillsRequest,
  ListSkillsResult,
  ReadResourceDirectoryRequest,
  ReadResourceDirectoryResult,
  Skill,
} from '@mokei/context-protocol'
import { SKILLS } from '@mokei/context-protocol'

import {
  checkSkillEntry,
  listedSkillFile,
  type SkillFile,
  SkillVerificationError,
  verifySkillFile,
} from './skill-verification.js'

export type SkillsClient = {
  listSkills(params?: ListParams<ListSkillsRequest['params']>): Promise<ListSkillsResult>
  getSkill(uri: string, options?: RequestOptions): Promise<GetSkillResult>
  readResourceDirectory(
    params: ListParams<ReadResourceDirectoryRequest['params']>,
  ): Promise<ReadResourceDirectoryResult>
  readSkillFile(entry: Skill, uri: string, options?: RequestOptions): Promise<SkillFile>
}

export function createSkillsClient<T extends ContextTypes>(client: ContextClient<T>): SkillsClient {
  return {
    async listSkills(params = {}) {
      const [, gateOptions] = splitRequestOptions(params)
      await requireClientExtension({
        client,
        definition: SKILLS,
        method: 'skills/list',
        ...gateOptions,
      })
      const result = await listPaged({
        client,
        method: 'skills/list',
        key: 'skills',
        send: (pageParams, options) => {
          return client.request(
            'skills/list',
            pageParams as ListSkillsRequest['params'],
            options,
          ) as Promise<PagedResult>
        },
        listParams: params,
      })
      return result as ListSkillsResult
    },

    async getSkill(uri, options) {
      await requireClientExtension({ client, definition: SKILLS, method: 'skills/get', ...options })
      const result = await client.request('skills/get', { uri }, options)
      if (result.skill.uri !== uri) {
        throw new SkillVerificationError({
          reason: 'response',
          uri,
          message: `skills/get for ${uri} returned the entry of ${result.skill.uri}`,
        })
      }
      return result
    },

    async readResourceDirectory(params) {
      const [, gateOptions] = splitRequestOptions(params)
      const settings = await requireClientExtension({
        client,
        definition: SKILLS,
        method: 'resources/directory/read',
        ...gateOptions,
      })
      if (settings.directoryRead !== true) {
        throw new ExtensionNotDeclaredError({ extension: `${SKILLS.id}#directoryRead` })
      }
      const result = await listPaged({
        client,
        method: 'resources/directory/read',
        key: 'resources',
        send: (pageParams, options) => {
          return client.request(
            'resources/directory/read',
            pageParams as ReadResourceDirectoryRequest['params'],
            options,
          ) as Promise<PagedResult>
        },
        listParams: params,
      })
      return result as ReadResourceDirectoryResult
    },

    async readSkillFile(entry, uri, options) {
      checkSkillEntry(entry)
      const listed = listedSkillFile(entry, uri)
      await requireClientExtension({
        client,
        definition: SKILLS,
        method: 'readSkillFile',
        ...options,
      })
      const result = await client.readResource({ ...options, uri, allowInputRequired: false })
      return await verifySkillFile({ entry, uri, listed, result })
    },
  }
}
