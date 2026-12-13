import type { DatabaseSync } from 'node:sqlite'
import type { FeatureContext } from '#/platform/server/runtime.server'
import { FOOD_HOSTS, FOOD_SOURCES, foodSource, type Food, type FoodData, type FoodSource, type FoodSourceId } from './catalog'
import { FoodFormatError, parseAfcdXlsx, parseUsdaZip } from './parse.server'

// No URL in it: some publishers' CDNs drop requests whose user agent has one.
const UA = 'Mozilla/5.0 (compatible; Outpost offline library)'
const MAX_FILE = 40 * 1024 * 1024

export const FOOD_MIGRATIONS = [
  `CREATE TABLE library_food (
     id        TEXT PRIMARY KEY,
     source    TEXT NOT NULL,
     name      TEXT NOT NULL,
     category  TEXT,
     kj        REAL,
     kcal      REAL,
     protein   REAL,
     fat       REAL,
     sat_fat   REAL,
     carbs     REAL,
     sugars    REAL,
     fibre     REAL,
     sodium    REAL
   );
   CREATE INDEX library_food_source ON library_food (source);
   CREATE VIRTUAL TABLE library_food_fts USING fts5 (name, id UNINDEXED, tokenize = 'porter unicode61 remove_diacritics 2');
   CREATE TABLE library_food_sources (
     id         TEXT PRIMARY KEY,
     url        TEXT NOT NULL,
     version    TEXT,
     foods      INTEGER NOT NULL,
     bytes      INTEGER NOT NULL,
     fetched_at INTEGER NOT NULL
   )`,
]

export class FoodError extends Error {}

interface SourceRow {
  id: string
  url: string
  version: string | null
  foods: number
  bytes: number
  fetched_at: number
}

interface FoodRow {
  id: string
  source: FoodSourceId
  name: string
  category: string | null
  kj: number | null
  kcal: number | null
  protein: number | null
  fat: number | null
  sat_fat: number | null
  carbs: number | null
  sugars: number | null
  fibre: number | null
  sodium: number | null
}

const toFood = (r: FoodRow): Food => ({
  id: r.id,
  source: r.source,
  name: r.name,
  category: r.category,
  kj: r.kj,
  kcal: r.kcal,
  protein: r.protein,
  fat: r.fat,
  satFat: r.sat_fat,
  carbs: r.carbs,
  sugars: r.sugars,
  fibre: r.fibre,
  sodium: r.sodium,
})

/** A version label from a file's address: a date in it, or a release number. */
export function versionOf(url: string): string | null {
  const name = decodeURIComponent(url.split('/').pop() ?? '')
  return /(\d{4}-\d{2}(?:-\d{2})?)/.exec(name)?.[1] ?? /release\s*(\d+)/i.exec(name)?.[0] ?? null
}

/** Words for a full-text match: each word as a prefix, all of them needed. */
export function ftsQuery(q: string): string | null {
  const words = q
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .split(/\s+/)
    .filter((w) => w.length > 0)
    .slice(0, 8)
  return words.length ? words.map((w) => `"${w}"*`).join(' ') : null
}

/**
 * Saves food composition data from the agencies that publish it, one source
 * at a time, into Outpost's database. The download itself isn't kept: only
 * the foods, which take a few MB. Only the hosts in the catalogue are
 * contacted.
 */
export class FoodManager {
  private queue: FoodSourceId[] = []
  private current: FoodSourceId | null = null
  private errors = new Map<string, string>()
  private stopped = false

  constructor(
    private readonly db: DatabaseSync,
    private readonly ctx: Pick<FeatureContext, 'log'>,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  stop(): void {
    this.stopped = true
    this.queue = []
  }

  private sourceRows(): Map<string, SourceRow> {
    const rows = this.db.prepare('SELECT * FROM library_food_sources').all() as unknown as SourceRow[]
    return new Map(rows.map((r) => [r.id, r]))
  }

  list(): FoodData {
    const rows = this.sourceRows()
    return {
      sources: FOOD_SOURCES.map((s) => {
        const r = rows.get(s.id)
        return {
          id: s.id,
          title: s.title,
          summary: s.summary,
          publisher: s.publisher,
          licence: s.licence,
          info: s.info,
          approxBytes: s.approxBytes,
          approxFoods: s.approxFoods,
          foods: r?.foods ?? null,
          version: r?.version ?? null,
          fetchedAt: r?.fetched_at ?? null,
          busy: this.current === s.id || this.queue.includes(s.id),
          error: this.errors.get(s.id) ?? null,
        }
      }),
      foods: this.count(),
    }
  }

  count(): number {
    return (this.db.prepare('SELECT COUNT(*) AS n FROM library_food').get() as { n: number }).n
  }

  /** Queues sources to save (or update), in the order given. */
  enqueue(ids: string[]): void {
    for (const id of ids) {
      if (!foodSource(id)) continue
      this.errors.delete(id)
      const sid = id as FoodSourceId
      if (this.current !== sid && !this.queue.includes(sid)) this.queue.push(sid)
    }
    void this.pump()
  }

  /** Waits for the queue to empty; for tests. */
  async idle(): Promise<void> {
    while (this.current || this.queue.length) await new Promise((r) => setTimeout(r, 10))
  }

  remove(id: string): void {
    this.db.exec('BEGIN')
    try {
      this.db.prepare('DELETE FROM library_food_fts WHERE id IN (SELECT id FROM library_food WHERE source = ?)').run(id)
      this.db.prepare('DELETE FROM library_food WHERE source = ?').run(id)
      this.db.prepare('DELETE FROM library_food_sources WHERE id = ?').run(id)
      this.db.exec('COMMIT')
    } catch (err) {
      this.db.exec('ROLLBACK')
      throw err
    }
    this.errors.delete(id)
  }

  private async pump(): Promise<void> {
    if (this.current || this.stopped) return
    const id = this.queue.shift()
    if (!id) return
    this.current = id
    try {
      await this.fetchSource(foodSource(id)!)
    } catch (err) {
      const message = err instanceof FoodError || err instanceof FoodFormatError ? err.message : 'Saving failed. Try again later.'
      if (!(err instanceof FoodError || err instanceof FoodFormatError)) this.ctx.log(`food ${id}:`, err)
      this.errors.set(id, message)
    } finally {
      this.current = null
      void this.pump()
    }
  }

  private async request(url: string): Promise<Response> {
    if (!FOOD_HOSTS.has(new URL(url).hostname)) throw new FoodError(`Not an allowed source: ${new URL(url).hostname}`)
    let res: Response
    try {
      res = await this.fetchImpl(url, { headers: { 'User-Agent': UA }, redirect: 'follow', signal: AbortSignal.timeout(120_000) })
    } catch {
      throw new FoodError("Couldn't reach the publisher. Saving food data needs the internet.")
    }
    if (!res.ok) throw new FoodError(`The publisher answered ${res.status}.`)
    return res
  }

  /** The newest file's address from the publisher's listing, or the catalogue's if that fails. */
  async resolveUrl(s: FoodSource): Promise<string> {
    if (!s.discover) return s.url
    try {
      const html = await (await this.request(s.discover.page)).text()
      const found = [...html.matchAll(new RegExp(s.discover.pattern.source, 'gi'))].map((m) => new URL(m[0], s.discover!.page).toString())
      if (!found.length) return s.url
      // Dated names sort by date.
      const pick = s.discover.pick === 'newest' ? [...found].sort().at(-1)! : found[0]!
      return FOOD_HOSTS.has(new URL(pick).hostname) ? pick : s.url
    } catch {
      return s.url
    }
  }

  private async fetchSource(s: FoodSource): Promise<void> {
    const url = await this.resolveUrl(s)
    const res = await this.request(url)
    const len = Number(res.headers.get('content-length'))
    if (len > MAX_FILE) throw new FoodError(`The file is larger than expected (${Math.round(len / 1e6)} MB).`)
    const buf = Buffer.from(await res.arrayBuffer())
    if (buf.length > MAX_FILE) throw new FoodError('The file is larger than expected.')
    if (this.stopped) return
    const foods = s.format === 'afcd-xlsx' ? parseAfcdXlsx(buf) : parseUsdaZip(buf, s.id)
    this.save(s.id, url, buf.length, foods)
    this.ctx.log(`food ${s.id}: saved ${foods.length} foods`)
  }

  /** Replaces a source's foods in one transaction. */
  save(source: FoodSourceId, url: string, bytes: number, foods: Food[]): void {
    this.db.exec('BEGIN')
    try {
      this.db.prepare('DELETE FROM library_food_fts WHERE id IN (SELECT id FROM library_food WHERE source = ?)').run(source)
      this.db.prepare('DELETE FROM library_food WHERE source = ?').run(source)
      const ins = this.db.prepare(
        `INSERT OR REPLACE INTO library_food (id, source, name, category, kj, kcal, protein, fat, sat_fat, carbs, sugars, fibre, sodium)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      const fts = this.db.prepare('INSERT INTO library_food_fts (name, id) VALUES (?, ?)')
      for (const f of foods) {
        ins.run(f.id, f.source, f.name, f.category, f.kj, f.kcal, f.protein, f.fat, f.satFat, f.carbs, f.sugars, f.fibre, f.sodium)
        fts.run(f.name, f.id)
      }
      this.db
        .prepare('INSERT OR REPLACE INTO library_food_sources (id, url, version, foods, bytes, fetched_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run(source, url, versionOf(url), foods.length, bytes, Date.now())
      this.db.exec('COMMIT')
    } catch (err) {
      this.db.exec('ROLLBACK')
      throw err
    }
  }

  /**
   * Foods whose names match, best first: closest match, then shorter (more
   * basic) names, then Australian data before American.
   */
  search(q: string, limit = 6): Food[] {
    const match = ftsQuery(q)
    if (!match) return []
    const rows = this.db
      .prepare(
        `SELECT f.* FROM library_food_fts t JOIN library_food f ON f.id = t.id
         WHERE library_food_fts MATCH ?
         ORDER BY bm25(library_food_fts) + length(f.name) * 0.01 + (CASE f.source WHEN 'afcd' THEN 0 ELSE 0.05 END)
         LIMIT ?`,
      )
      .all(match, limit) as unknown as FoodRow[]
    return rows.map(toFood)
  }

  get(id: string): Food | null {
    const r = this.db.prepare('SELECT * FROM library_food WHERE id = ?').get(id) as unknown as FoodRow | undefined
    return r ? toFood(r) : null
  }
}
