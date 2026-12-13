import { createServerFn } from '@tanstack/react-start'
import { getMcpKey, makeMcpKey, MCP_PATH, removeMcpKey } from './server/mcp.server'
import { getPlatform } from './server/platform.server'

export interface McpConnection {
  /** The key assistants send, or null while the connection is off. */
  key: string | null
  path: string
}

export const getMcpConnection = createServerFn({ method: 'GET' }).handler(async (): Promise<McpConnection> => ({
  key: getMcpKey(getPlatform().settings),
  path: MCP_PATH,
}))

/** Makes a new key; the old one stops working at once. */
export const newMcpKey = createServerFn({ method: 'POST' }).handler(async (): Promise<McpConnection> => ({
  key: makeMcpKey(getPlatform().settings),
  path: MCP_PATH,
}))

export const turnOffMcp = createServerFn({ method: 'POST' }).handler(async (): Promise<McpConnection> => {
  removeMcpKey(getPlatform().settings)
  return { key: null, path: MCP_PATH }
})
