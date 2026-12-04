import type { DiscoverResult, ProtocolVersion, ServerCapabilities } from '@mokei/context-protocol'

export type DiscoverParams = {
  capabilities: ServerCapabilities
  protocolVersions: Array<ProtocolVersion>
  instructions?: string
}

export function buildDiscoverResult(
  params: DiscoverParams,
): Omit<DiscoverResult, 'resultType' | '_meta'> {
  return {
    capabilities: params.capabilities,
    supportedVersions: params.protocolVersions,
    ...(params.instructions == null ? {} : { instructions: params.instructions }),
  }
}
