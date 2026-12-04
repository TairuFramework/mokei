import { serveProcess } from '@mokei/context-server-node'

import { createMokeiMRTRConfig } from './mrtr-fixture.ts'

serveProcess(createMokeiMRTRConfig(['2026-07-28']))
