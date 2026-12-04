import { serveStdio } from '@modelcontextprotocol/server/stdio'

import { createSDKPaginationServer } from './pagination-fixture.ts'

serveStdio(() => createSDKPaginationServer())
