import { serveStdio } from '@modelcontextprotocol/server/stdio'

import { createSDKMRTRServer } from './mrtr-fixture.ts'

serveStdio(() => createSDKMRTRServer(), { legacy: 'reject' })
