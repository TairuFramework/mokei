import { serveStdio } from '@modelcontextprotocol/server/stdio'

import { createSDKServer } from './fixture.ts'

serveStdio(() => createSDKServer())
