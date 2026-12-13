import { useEffect, useId, useState } from 'react'
import { getMcpConnection, newMcpKey, turnOffMcp, type McpConnection } from '#/platform/mcp.functions'

/** Lets an assistant on the home network (Quill) search and read the Library, with a key made here. */
export function ConnectionsPanel() {
  const id = useId()
  const [conn, setConn] = useState<McpConnection | null>(null)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<{ tone: 'good' | 'bad'; text: string } | null>(null)

  useEffect(() => {
    void getMcpConnection().then(setConn)
  }, [])

  async function run(fn: () => Promise<McpConnection>, done: string) {
    setBusy(true)
    setMessage(null)
    try {
      setConn(await fn())
      setMessage({ tone: 'good', text: done })
    } catch (err) {
      setMessage({ tone: 'bad', text: (err as Error).message })
    } finally {
      setBusy(false)
    }
  }

  async function copy(text: string) {
    try {
      await navigator.clipboard.writeText(text)
      setMessage({ tone: 'good', text: 'Copied.' })
    } catch {
      // Clipboard needs a secure page; the text is on screen to copy by hand.
      setMessage({ tone: 'bad', text: "This browser won't copy from here. Select the text and copy it." })
    }
  }

  const address = conn && typeof window !== 'undefined' ? `${window.location.origin}${conn.path}` : ''

  return (
    <section id="connections" className="card" aria-labelledby={`${id}-title`}>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
        <h2 id={`${id}-title`}>Connections</h2>
        <span className="muted" style={{ fontSize: 14 }}>
          Let Quill, or another assistant at home that speaks MCP, search and read the Library. It can only read; it can't change anything.
        </span>
      </div>
      {!conn ? (
        <span className="muted">Loading…</span>
      ) : conn.key ? (
        <div className="form-grid">
          <label className="field" htmlFor={`${id}-address`}>
            <span>Address</span>
            <input id={`${id}-address`} readOnly value={address} onFocus={(e) => e.currentTarget.select()} />
            <small>In Quill: Settings › Connections › Any MCP server, with this address and key.</small>
          </label>
          <label className="field" htmlFor={`${id}-key`}>
            <span>Key</span>
            <input id={`${id}-key`} readOnly className="mono" value={conn.key} onFocus={(e) => e.currentTarget.select()} />
            <small>Sent as Authorization: Bearer. Anyone with it can read the Library, like anyone at home can.</small>
          </label>
        </div>
      ) : (
        <span className="muted" style={{ fontSize: 14 }}>
          Off. Make a key to turn it on.
        </span>
      )}
      {message && <div className={`notice ${message.tone}`}>{message.text}</div>}
      {conn && (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
          {conn.key ? (
            <>
              <button type="button" className="btn" disabled={busy} onClick={() => copy(conn.key!)}>
                Copy key
              </button>
              <button type="button" className="btn secondary" disabled={busy} onClick={() => run(() => newMcpKey(), 'New key made. The old one no longer works.')}>
                Make a new key
              </button>
              <button type="button" className="btn secondary" disabled={busy} onClick={() => run(() => turnOffMcp(), 'Turned off.')}>
                Turn off
              </button>
            </>
          ) : (
            <button type="button" className="btn" disabled={busy} onClick={() => run(() => newMcpKey(), 'Key made. Copy it into Quill.')}>
              Make a key
            </button>
          )}
        </div>
      )}
    </section>
  )
}
