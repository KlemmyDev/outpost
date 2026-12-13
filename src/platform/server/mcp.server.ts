import { randomBytes, timingSafeEqual } from 'node:crypto'
import type { SettingsStore } from './settings.server'

/**
 * Outpost as an MCP server, so an assistant on the home network (Quill) can
 * use it as a tool. This is the protocol side: JSON-RPC over plain HTTP POST,
 * with no sessions and no streaming, which is all the tools need. Features
 * bring the tools themselves (see `src/features/library/mcp.server.ts`).
 */

export const MCP_PATH = '/api/mcp'
export const MCP_KEY_SETTING = 'mcp.key'
const PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05']

export interface McpTool {
  name: string
  description: string
  inputSchema: Record<string, unknown>
  /** Tools only read; this tells the assistant so. */
  readOnly: true
  /** Returns text for the model. Throw a `ToolError` for a mistake the model can fix. */
  run: (args: Record<string, unknown>) => Promise<string>
}

/** A mistake in how a tool was called, reported to the model instead of as a server error. */
export class ToolError extends Error {}

interface Rpc {
  jsonrpc?: string
  id?: string | number | null
  method?: string
  params?: Record<string, unknown>
}

const reply = (id: Rpc['id'], result: unknown) => ({ jsonrpc: '2.0', id: id ?? null, result })
const error = (id: Rpc['id'], code: number, message: string) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } })

/** Answers one JSON-RPC message, or returns null for a notification. */
export async function handleRpc(msg: Rpc, tools: McpTool[], version: string): Promise<unknown> {
  if (typeof msg !== 'object' || msg === null || typeof msg.method !== 'string') return error(msg?.id, -32600, 'Not a JSON-RPC request.')
  const isNotification = msg.id === undefined
  if (isNotification) return null
  switch (msg.method) {
    case 'initialize': {
      const asked = typeof msg.params?.protocolVersion === 'string' ? msg.params.protocolVersion : ''
      return reply(msg.id, {
        protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
        capabilities: { tools: {} },
        serverInfo: { name: 'outpost', title: 'Outpost', version },
        instructions:
          "Outpost is the home's offline library: Wikipedia, WikiMed, Australian first aid and emergency guides and more, and food composition data when it's saved. Search once, then read the best result. Read one section of a long article rather than all of it.",
      })
    }
    case 'ping':
      return reply(msg.id, {})
    case 'tools/list':
      return reply(msg.id, {
        tools: tools.map((t) => ({
          name: t.name,
          description: t.description,
          inputSchema: t.inputSchema,
          annotations: { readOnlyHint: t.readOnly, openWorldHint: false },
        })),
      })
    case 'tools/call': {
      const name = msg.params?.name
      const tool = tools.find((t) => t.name === name)
      if (!tool) return error(msg.id, -32602, `There's no tool called ${String(name)}.`)
      const args = (typeof msg.params?.arguments === 'object' && msg.params.arguments) || {}
      try {
        const text = await tool.run(args as Record<string, unknown>)
        return reply(msg.id, { content: [{ type: 'text', text }], isError: false })
      } catch (err) {
        if (!(err instanceof ToolError)) console.error(`MCP tool ${tool.name} failed`, err)
        const text = err instanceof Error ? err.message : 'The tool failed.'
        return reply(msg.id, { content: [{ type: 'text', text }], isError: true })
      }
    }
    default:
      return error(msg.id, -32601, `Outpost doesn't support ${msg.method}.`)
  }
}

/** Answers a POSTed body: one message or a batch. Null means there's nothing to send back. */
export async function handleBody(body: unknown, tools: McpTool[], version: string): Promise<unknown> {
  if (Array.isArray(body)) {
    const out = (await Promise.all(body.map((m) => handleRpc(m as Rpc, tools, version)))).filter((r) => r !== null)
    return out.length ? out : null
  }
  return handleRpc(body as Rpc, tools, version)
}

// The key Quill sends as `Authorization: Bearer <key>`. None set means the connection is off.

export function getMcpKey(settings: SettingsStore): string | null {
  return settings.get(MCP_KEY_SETTING)
}

export function makeMcpKey(settings: SettingsStore): string {
  const key = `outpost_${randomBytes(24).toString('base64url')}`
  settings.set(MCP_KEY_SETTING, key)
  return key
}

export function removeMcpKey(settings: SettingsStore): void {
  settings.delete(MCP_KEY_SETTING)
}

/** Whether a request carries the key. Compared in constant time. */
export function keyMatches(request: Request, key: string | null): boolean {
  if (!key) return false
  const m = /^Bearer\s+(.+)$/i.exec(request.headers.get('authorization') ?? '')
  if (!m) return false
  const a = Buffer.from(m[1]!.trim())
  const b = Buffer.from(key)
  return a.length === b.length && timingSafeEqual(a, b)
}
