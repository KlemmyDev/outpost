import { createFileRoute } from '@tanstack/react-router'
import { foodTools, librarySource, libraryTools } from '#/features/library/mcp.server'
import { getLibraryReady } from '#/features/library/server'
import { json } from '#/platform/server/http.server'
import { getMcpKey, handleBody, keyMatches, type McpTool } from '#/platform/server/mcp.server'
import { getPlatform } from '#/platform/server/platform.server'

/** The address Outpost was reached at, through a reverse proxy if there is one. */
function originOf(request: Request): string {
  const url = new URL(request.url)
  const host = request.headers.get('x-forwarded-host')?.split(',')[0]?.trim() || url.host
  const proto = request.headers.get('x-forwarded-proto')?.split(',')[0]?.trim() || url.protocol.replace(':', '')
  return `${proto}://${host}`
}

async function tools(request: Request): Promise<McpTool[]> {
  const p = getPlatform()
  const out: McpTool[] = []
  if (p.features.isEnabled('library')) {
    const library = await getLibraryReady()
    if (library) {
      out.push(...libraryTools(librarySource(library), originOf(request)))
      // Only offered once some food data is saved, so it costs nothing until then.
      if (library.food.count() > 0) out.push(...foodTools(library.food))
    }
  }
  return out
}

const rpcError = (status: number, message: string) => json({ jsonrpc: '2.0', id: null, error: { code: -32001, message } }, status)

/**
 * POST /api/mcp  Outpost's tools for an assistant on the home network (Quill),
 * over MCP's streamable HTTP transport, answering with plain JSON. Needs
 * `Authorization: Bearer <key>`, with the key made in Settings › Connections.
 */
export const Route = createFileRoute('/api/mcp')({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const p = getPlatform()
        const key = getMcpKey(p.settings)
        if (!key) return rpcError(403, 'The assistant connection is off. Make a key in Outpost under Settings › Connections.')
        if (!keyMatches(request, key)) return rpcError(401, "That key isn't right. Copy it again from Settings › Connections.")
        let body: unknown
        try {
          body = await request.json()
        } catch {
          return json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: "The request wasn't JSON." } }, 400)
        }
        const answer = await handleBody(body, await tools(request), p.version.version)
        return answer === null ? new Response(null, { status: 202 }) : json(answer)
      },
      // No server-to-client stream and no sessions.
      GET: () => new Response(null, { status: 405, headers: { Allow: 'POST' } }),
      DELETE: () => new Response(null, { status: 405, headers: { Allow: 'POST' } }),
    },
  },
})
