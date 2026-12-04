import { serveProcess } from '@mokei/context-server-node'

import { createMokeiConfig } from './fixture.ts'

serveProcess(createMokeiConfig(['2025-11-25']))
