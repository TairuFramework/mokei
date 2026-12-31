import type { ReadResourceResult, Skill, SkillResource } from '@mokei/context-protocol'
import {
  computeDigest,
  decodeExactUTF8,
  frontmatterEquals,
  isValidDigest,
  isValidSkillName,
  isValidSkillURI,
  isWithinSkill,
  parseSkillFrontmatter,
  SKILL_LIMITS,
} from '@mokei/extension-skills'
import { fromB64 } from '@sozai/codec'

export type SkillVerificationReason =
  'invalid-entry' | 'limits' | 'unlisted' | 'response' | 'size' | 'digest' | 'frontmatter'

export type SkillVerificationErrorParams = {
  reason: SkillVerificationReason
  uri: string
  message: string
  cause?: unknown
}

export class SkillVerificationError extends Error {
  #reason: SkillVerificationReason
  #uri: string

  constructor(params: SkillVerificationErrorParams) {
    super(params.message, { cause: params.cause })
    this.name = 'SkillVerificationError'
    this.#reason = params.reason
    this.#uri = params.uri
  }

  get reason(): SkillVerificationReason {
    return this.#reason
  }

  get uri(): string {
    return this.#uri
  }
}

export type SkillFile = {
  uri: string
  mimeType?: string
  bytes: Uint8Array
  text?: string
}

const SKILL_FILE = 'SKILL.md'

function fail({ reason, uri, message, cause }: SkillVerificationErrorParams): never {
  throw new SkillVerificationError({ reason, uri, message, cause })
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0
}

function checkEntryURI(uri: string, name: string): void {
  if (!isValidSkillURI(uri)) {
    fail({
      reason: 'invalid-entry',
      uri,
      message: `Skill entry URI ${uri} is not a valid skill URI`,
    })
  }
  const segments = uri.slice(uri.indexOf('://') + 3).split('/')
  if (segments.length < 2 || segments[segments.length - 1] !== SKILL_FILE) {
    fail({
      reason: 'invalid-entry',
      uri,
      message: `Skill entry URI ${uri} must end in /${SKILL_FILE}`,
    })
  }
  const segment = segments[segments.length - 2] as string
  if (!isValidSkillName(segment) || segment !== name) {
    fail({
      reason: 'invalid-entry',
      uri,
      message: `Skill entry URI ${uri} does not name the skill "${name}"`,
    })
  }
}

export function checkSkillEntry(entry: Skill): void {
  const value: unknown = entry
  if (!isRecord(value) || typeof value.uri !== 'string') {
    fail({
      reason: 'invalid-entry',
      uri: '',
      message: 'Skill entry must be an object with a string uri',
    })
  }
  const uri = value.uri
  const frontmatter = value.frontmatter
  if (
    !isRecord(frontmatter) ||
    !isNonEmptyString(frontmatter.name) ||
    !isNonEmptyString(frontmatter.description)
  ) {
    fail({
      reason: 'invalid-entry',
      uri,
      message: 'Skill frontmatter must carry a non-empty name and description',
    })
  }
  checkEntryURI(uri, frontmatter.name)

  const resources = value.resources
  if (resources === 'dynamic') {
    return
  }
  if (!Array.isArray(resources)) {
    fail({ reason: 'invalid-entry', uri, message: 'Skill resources must be an array or "dynamic"' })
  }
  const seen = new Set<string>()
  let total = 0
  for (const file of resources) {
    if (!isRecord(file) || typeof file.uri !== 'string') {
      fail({ reason: 'invalid-entry', uri, message: 'Every skill resource must have a string uri' })
    }
    if (seen.has(file.uri)) {
      fail({ reason: 'invalid-entry', uri, message: `${file.uri} is listed more than once` })
    }
    seen.add(file.uri)
    if (!isWithinSkill(uri, file.uri)) {
      fail({
        reason: 'invalid-entry',
        uri,
        message: `${file.uri} is not a valid URI within the skill`,
      })
    }
    if (typeof file.digest !== 'string' || !isValidDigest(file.digest)) {
      fail({ reason: 'invalid-entry', uri, message: `${file.uri} has an invalid digest` })
    }
    if (typeof file.size !== 'number' || !Number.isSafeInteger(file.size) || file.size < 0) {
      fail({ reason: 'invalid-entry', uri, message: `${file.uri} has an invalid size` })
    }
    total += file.size
  }
  if (!seen.has(uri)) {
    fail({ reason: 'invalid-entry', uri, message: `Skill resources must list ${uri}` })
  }
  if (resources.length > SKILL_LIMITS.maxFiles) {
    fail({
      reason: 'limits',
      uri,
      message: `Skill lists ${resources.length} files, over ${SKILL_LIMITS.maxFiles}`,
    })
  }
  if (total > SKILL_LIMITS.maxBytes) {
    fail({
      reason: 'limits',
      uri,
      message: `Skill files total ${total} bytes, over ${SKILL_LIMITS.maxBytes}`,
    })
  }
}

export function listedSkillFile(entry: Skill, uri: string): SkillResource | null {
  if (entry.resources === 'dynamic') {
    if (!isWithinSkill(entry.uri, uri)) {
      fail({ reason: 'unlisted', uri, message: `${uri} is not within the skill ${entry.uri}` })
    }
    return null
  }
  const listed = entry.resources.find((file) => file.uri === uri)
  if (listed == null) {
    fail({ reason: 'unlisted', uri, message: `${uri} is not listed by the skill ${entry.uri}` })
  }
  return listed
}

function contentBytes(
  result: ReadResourceResult,
  uri: string,
): { bytes: Uint8Array; content: Record<string, unknown>; isText: boolean } {
  const contents: unknown = (result as { contents?: unknown }).contents
  if (!Array.isArray(contents) || contents.length !== 1) {
    fail({ reason: 'response', uri, message: `Expected exactly one content entry for ${uri}` })
  }
  const content: unknown = contents[0]
  if (!isRecord(content) || content.uri !== uri) {
    fail({ reason: 'response', uri, message: `The content entry does not match ${uri}` })
  }
  const hasText = Object.hasOwn(content, 'text')
  if (hasText === Object.hasOwn(content, 'blob')) {
    fail({
      reason: 'response',
      uri,
      message: `The content entry for ${uri} must carry exactly one of text or blob`,
    })
  }
  if (hasText) {
    if (typeof content.text !== 'string') {
      fail({ reason: 'response', uri, message: `The text content for ${uri} is not a string` })
    }
    return { bytes: new TextEncoder().encode(content.text), content, isText: true }
  }
  if (typeof content.blob !== 'string') {
    fail({ reason: 'response', uri, message: `The blob content for ${uri} is not a string` })
  }
  try {
    return { bytes: fromB64(content.blob), content, isText: false }
  } catch (cause) {
    fail({
      reason: 'response',
      uri,
      message: `The blob content for ${uri} is not valid base64`,
      cause,
    })
  }
}

export type VerifySkillFileParams = {
  entry: Skill
  uri: string
  listed: SkillResource | null
  result: ReadResourceResult
}

export async function verifySkillFile({
  entry,
  uri,
  listed,
  result,
}: VerifySkillFileParams): Promise<SkillFile> {
  const { bytes, content, isText } = contentBytes(result, uri)
  if (listed != null) {
    if (bytes.length !== listed.size) {
      fail({
        reason: 'size',
        uri,
        message: `${uri} is ${bytes.length} bytes, the entry lists ${listed.size}`,
      })
    }
    if ((await computeDigest(bytes)) !== listed.digest) {
      fail({ reason: 'digest', uri, message: `${uri} does not match the digest the entry lists` })
    }
  }
  const decoded = decodeExactUTF8(bytes)
  if (uri === entry.uri) {
    if (decoded == null) {
      fail({ reason: 'frontmatter', uri, message: `${uri} is not valid UTF-8` })
    }
    let frontmatter: Record<string, unknown>
    try {
      frontmatter = parseSkillFrontmatter(decoded)
    } catch (cause) {
      fail({ reason: 'frontmatter', uri, message: `${uri} has no readable frontmatter`, cause })
    }
    if (!frontmatterEquals(frontmatter, entry.frontmatter)) {
      fail({
        reason: 'frontmatter',
        uri,
        message: `The frontmatter of ${uri} differs from the entry`,
      })
    }
  }
  const file: SkillFile = { uri, bytes }
  if (typeof content.mimeType === 'string') {
    file.mimeType = content.mimeType
  }
  if (isText && decoded != null) {
    file.text = decoded
  }
  return file
}
