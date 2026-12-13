import { useCallback, useEffect, useState } from 'react'
import { formatBytes } from '#/platform/ui/format'
import type { FoodData, FoodSourceState } from '../food/catalog'
import { getFoodData, removeFoodData, saveFoodData } from '../library.functions'

/**
 * Food data on the Sources screen: what foods contain per 100 g, from the
 * agencies that measure them. Saved into Outpost's database for assistants
 * (Quill) to look up through Settings › Connections.
 */
export function FoodSection() {
  const [data, setData] = useState<FoodData | null>(null)
  const [error, setError] = useState<string | null>(null)

  const load = useCallback(async () => setData(await getFoodData()), [])
  useEffect(() => {
    load().catch((err: Error) => setError(err.message))
  }, [load])

  const busy = data?.sources.some((s) => s.busy) ?? false
  useEffect(() => {
    if (!busy) return
    const t = setInterval(() => void load().catch(() => {}), 1200)
    return () => clearInterval(t)
  }, [busy, load])

  async function act(fn: () => Promise<FoodData>) {
    setError(null)
    try {
      setData(await fn())
    } catch (err) {
      setError((err as Error).message)
    }
  }

  if (!data) return null
  const missing = data.sources.filter((s) => s.foods === null)
  const missingBytes = missing.reduce((n, s) => n + s.approxBytes, 0)
  const saved = data.sources.length - missing.length

  return (
    <section className="card" aria-labelledby="food-title">
      <div className="card-head">
        <h2 id="food-title">Food data</h2>
        <span className="mono">
          {saved} OF {data.sources.length} SAVED{data.foods ? ` · ${data.foods.toLocaleString('en-AU')} FOODS` : ''}
        </span>
      </div>
      <p className="muted" style={{ margin: 0, lineHeight: 1.55 }}>
        Energy, protein, fat, carbohydrate, sugars, fibre and sodium per 100 g for thousands of foods, from the agencies that measure them. Quill
        can look foods up once it's connected (Settings › Connections). Each is a few MB, downloaded straight from its publisher.
      </p>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
        {missing.length > 0 && (
          <button type="button" className="btn accent" disabled={busy} onClick={() => act(() => saveFoodData({ data: { ids: missing.map((s) => s.id) } }))}>
            {busy ? 'Saving…' : `Save ${missing.length === data.sources.length ? 'all' : `the other ${missing.length}`} (about ${formatBytes(missingBytes)})`}
          </button>
        )}
        {saved > 0 && (
          <button
            type="button"
            className="btn secondary"
            disabled={busy}
            onClick={() => act(() => saveFoodData({ data: { ids: data.sources.filter((s) => s.foods !== null).map((s) => s.id) } }))}
          >
            Check for new versions
          </button>
        )}
      </div>
      {error && <div className="notice bad">{error}</div>}
      <div className="rows">
        {data.sources.map((s) => (
          <FoodRow
            key={s.id}
            s={s}
            onSave={() => act(() => saveFoodData({ data: { ids: [s.id] } }))}
            onRemove={() => act(() => removeFoodData({ data: { id: s.id } }))}
          />
        ))}
      </div>
    </section>
  )
}

function FoodRow({ s, onSave, onRemove }: { s: FoodSourceState; onSave: () => void; onRemove: () => void }) {
  const count = (s.foods ?? s.approxFoods).toLocaleString('en-AU')
  return (
    <div className="row lib-installed">
      <span style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 }}>
        <strong>{s.title}</strong>
        <span className="muted" style={{ fontSize: 13 }}>
          {s.summary}
        </span>
        <span className="muted" style={{ fontSize: 12 }}>
          {s.foods !== null ? `${count} foods` : `About ${count} foods · ${formatBytes(s.approxBytes)}`}
          {s.version ? ` · ${s.version}` : ''} · {s.licence}
          {s.error ? ` · ${s.error}` : ''}
        </span>
      </span>
      <span className="dl-actions">
        <a className="tool-btn" href={s.info} target="_blank" rel="noopener noreferrer" aria-label={`${s.title} on the publisher's site`}>
          Source ↗
        </a>
        {s.busy ? (
          <span className="mono">SAVING…</span>
        ) : s.foods !== null ? (
          <button type="button" className="tool-btn" onClick={onRemove}>
            Remove
          </button>
        ) : (
          <button type="button" className="tool-btn accent" onClick={onSave}>
            Save
          </button>
        )}
      </span>
    </div>
  )
}
