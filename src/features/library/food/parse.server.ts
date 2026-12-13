import { inflateRawSync } from 'node:zlib'
import type { Food, FoodSourceId } from './catalog'

/**
 * Reading the agencies' files: zips (USDA's CSVs, and .xlsx, which is a zip
 * of XML), CSV, and the one spreadsheet AFCD publishes its nutrients in.
 * Small, dependency-free readers: the files are a few MB and well formed.
 */

export class FoodFormatError extends Error {}

// Zip

/** The files in a zip, by name, read when asked for. Stored and deflated entries only (all these files use). */
export function readZip(buf: Buffer): Map<string, () => Buffer> {
  // The end-of-central-directory record is in the last 64 KB.
  let eocd = -1
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65_557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i
      break
    }
  }
  if (eocd < 0) throw new FoodFormatError("The download isn't a zip file.")
  const count = buf.readUInt16LE(eocd + 10)
  let p = buf.readUInt32LE(eocd + 16)
  const out = new Map<string, () => Buffer>()
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new FoodFormatError('The zip file is damaged.')
    const method = buf.readUInt16LE(p + 10)
    const size = buf.readUInt32LE(p + 20)
    const nameLen = buf.readUInt16LE(p + 28)
    const extraLen = buf.readUInt16LE(p + 30)
    const commentLen = buf.readUInt16LE(p + 32)
    const local = buf.readUInt32LE(p + 42)
    const name = buf.toString('utf8', p + 46, p + 46 + nameLen)
    p += 46 + nameLen + extraLen + commentLen
    out.set(name, () => {
      if (buf.readUInt32LE(local) !== 0x04034b50) throw new FoodFormatError('The zip file is damaged.')
      const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28)
      const data = buf.subarray(start, start + size)
      if (method === 0) return Buffer.from(data)
      if (method === 8) return inflateRawSync(data)
      throw new FoodFormatError(`The zip uses a compression Outpost can't read (${method}).`)
    })
  }
  return out
}

/** The entry whose name ends with `/<base>` (or is `<base>`), wherever the zip keeps it. */
function entry(zip: Map<string, () => Buffer>, base: string): Buffer | null {
  for (const [name, read] of zip) if (name === base || name.endsWith(`/${base}`)) return read()
  return null
}

// CSV

/** Parses CSV (RFC 4180: quoted fields, doubled quotes, newlines in quotes). Calls `row` for each record. */
export function parseCsv(text: string, row: (fields: string[]) => void): void {
  let fields: string[] = []
  let field = ''
  let quoted = false
  let i = text.charCodeAt(0) === 0xfeff ? 1 : 0
  for (; i < text.length; i++) {
    const c = text[i]!
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') {
          field += '"'
          i++
        } else quoted = false
      } else field += c
    } else if (c === '"') quoted = true
    else if (c === ',') {
      fields.push(field)
      field = ''
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++
      fields.push(field)
      if (fields.length > 1 || fields[0] !== '') row(fields)
      fields = []
      field = ''
    } else field += c
  }
  if (field !== '' || fields.length) {
    fields.push(field)
    row(fields)
  }
}

/** CSV rows as objects keyed by the header, only the columns asked for. */
function csvTable(text: string, cols: string[], each: (r: Record<string, string>) => void): void {
  let index: number[] | null = null
  parseCsv(text, (f) => {
    if (!index) {
      index = cols.map((c) => f.indexOf(c))
      const missing = cols.filter((_, i) => index![i] === -1)
      if (missing.length) throw new FoodFormatError(`The file is missing columns: ${missing.join(', ')}.`)
      return
    }
    const r: Record<string, string> = {}
    for (let i = 0; i < cols.length; i++) r[cols[i]!] = f[index[i]!] ?? ''
    each(r)
  })
}

const num = (s: string | undefined): number | null => {
  if (s === undefined) return null
  const t = s.trim()
  if (!t) return null
  const n = Number(t)
  return Number.isFinite(n) ? n : null
}

const round = (n: number | null, places = 1): number | null => (n === null ? null : Math.round(n * 10 ** places) / 10 ** places)

const KJ_PER_KCAL = 4.184

// USDA FoodData Central (CSV download)

/**
 * USDA nutrient ids for each value, best first. Foundation Foods often have
 * only the Atwater energy figures, fat as NLEA total, and carbohydrate by
 * summation, so those stand in when the usual ones are missing.
 */
const USDA_NUTRIENTS = {
  kcal: [1008, 2047, 2048],
  kj: [1062],
  protein: [1003],
  fat: [1004, 1085],
  satFat: [1258],
  carbs: [1005, 1050],
  sugars: [2000, 1063],
  fibre: [1079],
  sodium: [1093],
} as const
type Key = keyof typeof USDA_NUTRIENTS
const WANTED = new Map<number, { key: Key; rank: number }>()
for (const [key, ids] of Object.entries(USDA_NUTRIENTS) as [Key, readonly number[]][]) ids.forEach((id, rank) => WANTED.set(id, { key, rank }))

/** Foods from a FoodData Central CSV zip (Foundation Foods or SR Legacy). Samples and lab rows are left out. */
export function parseUsdaZip(buf: Buffer, source: FoodSourceId): Food[] {
  const zip = readZip(buf)
  const foodCsv = entry(zip, 'food.csv')
  const nutrientCsv = entry(zip, 'food_nutrient.csv')
  if (!foodCsv || !nutrientCsv) throw new FoodFormatError("The download doesn't look like a FoodData Central CSV file.")
  const categories = new Map<string, string>()
  const catCsv = entry(zip, 'food_category.csv')
  if (catCsv) csvTable(catCsv.toString('utf8'), ['id', 'description'], (r) => categories.set(r.id!, r.description!))

  const foods = new Map<string, { name: string; category: string | null; v: Partial<Record<Key, { value: number; rank: number }>> }>()
  csvTable(foodCsv.toString('utf8'), ['fdc_id', 'data_type', 'description', 'food_category_id'], (r) => {
    if (r.data_type !== 'foundation_food' && r.data_type !== 'sr_legacy_food') return
    foods.set(r.fdc_id!, { name: r.description!.trim(), category: categories.get(r.food_category_id!) ?? null, v: {} })
  })
  csvTable(nutrientCsv.toString('utf8'), ['fdc_id', 'nutrient_id', 'amount'], (r) => {
    const f = foods.get(r.fdc_id!)
    const want = WANTED.get(Number(r.nutrient_id))
    const value = num(r.amount)
    if (!f || !want || value === null) return
    const had = f.v[want.key]
    if (!had || want.rank < had.rank) f.v[want.key] = { value, rank: want.rank }
  })

  const out: Food[] = []
  for (const [id, f] of foods) {
    const g = (k: Key) => f.v[k]?.value ?? null
    let kcal = g('kcal')
    let kj = g('kj')
    if (kcal === null && kj !== null) kcal = kj / KJ_PER_KCAL
    if (kj === null && kcal !== null) kj = kcal * KJ_PER_KCAL
    if (!f.name) continue
    out.push({
      id: `${source}:${id}`,
      source,
      name: f.name,
      category: f.category,
      kj: round(kj, 0),
      kcal: round(kcal, 0),
      protein: round(g('protein')),
      fat: round(g('fat')),
      satFat: round(g('satFat')),
      carbs: round(g('carbs')),
      sugars: round(g('sugars')),
      fibre: round(g('fibre')),
      sodium: round(g('sodium'), 0),
    })
  }
  if (!out.length) throw new FoodFormatError('The FoodData Central file had no foods in it.')
  return out
}

// Excel (.xlsx)

const XML_ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }
const unxml = (s: string) =>
  s.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (m, e: string) =>
    e[0] === '#' ? String.fromCodePoint(e[1] === 'x' || e[1] === 'X' ? Number.parseInt(e.slice(2), 16) : Number(e.slice(1))) : (XML_ENTITIES[e] ?? m),
  )

/** The text of every `<t>` inside a piece of XML, joined (rich text keeps its runs in several). */
const texts = (xml: string) => [...xml.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)].map((m) => unxml(m[1]!)).join('')

/** Column letters to a 0-based index: A → 0, AA → 26. */
function colIndex(ref: string): number {
  let n = 0
  for (const ch of ref) {
    const c = ch.charCodeAt(0)
    if (c < 65 || c > 90) break
    n = n * 26 + (c - 64)
  }
  return n - 1
}

/** Each sheet of a workbook as rows of cell text, in order. */
export function readXlsx(buf: Buffer): { name: string; rows: string[][] }[] {
  const zip = readZip(buf)
  const read = (path: string) => {
    const f = zip.get(path)
    return f ? f().toString('utf8') : null
  }
  const workbook = read('xl/workbook.xml')
  if (!workbook) throw new FoodFormatError("The download isn't an Excel workbook.")
  const shared = [...(read('xl/sharedStrings.xml') ?? '').matchAll(/<si>([\s\S]*?)<\/si>/g)].map((m) => texts(m[1]!))
  const rels = new Map<string, string>()
  for (const m of (read('xl/_rels/workbook.xml.rels') ?? '').matchAll(/<Relationship\b[^>]*>/g)) {
    const id = /\bId="([^"]+)"/.exec(m[0])?.[1]
    const target = /\bTarget="([^"]+)"/.exec(m[0])?.[1]
    if (id && target) rels.set(id, target.startsWith('/') ? target.slice(1) : `xl/${target}`)
  }
  const sheets: { name: string; rows: string[][] }[] = []
  for (const m of workbook.matchAll(/<sheet\b[^>]*>/g)) {
    const name = unxml(/\bname="([^"]*)"/.exec(m[0])?.[1] ?? '')
    const rid = /\br:id="([^"]+)"/.exec(m[0])?.[1]
    const xml = rid && rels.get(rid) ? read(rels.get(rid)!) : null
    if (!xml) continue
    const rows: string[][] = []
    for (const r of xml.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
      const cells: string[] = []
      for (const c of r[1]!.matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
        const attrs = c[1]!
        const body = c[2] ?? ''
        const ref = /\br="([A-Z]+)\d+"/.exec(attrs)?.[1]
        const type = /\bt="(\w+)"/.exec(attrs)?.[1]
        const v = /<v>([\s\S]*?)<\/v>/.exec(body)?.[1]
        const value = type === 's' ? (shared[Number(v)] ?? '') : type === 'inlineStr' ? texts(body) : v !== undefined ? unxml(v) : ''
        cells[ref ? colIndex(ref) : cells.length] = value
      }
      rows.push(Array.from(cells, (x) => x ?? ''))
    }
    sheets.push({ name, rows })
  }
  return sheets
}

// AFCD (FSANZ's nutrient profiles workbook)

const norm = (s: string) => s.toLowerCase().replace(/\s+/g, ' ').trim()

/** Each value's column, found by its heading; the first pattern that matches wins. */
const AFCD_COLUMNS: Record<'key' | 'name' | 'category' | Key, RegExp[]> = {
  key: [/^public food key/, /food key/, /^food id/],
  name: [/^food name/, /^name$/],
  category: [/classification name/, /food group name/],
  kj: [/^energy with dietary fibre, equated \(kj\)/, /^energy.*with dietary fibre.*\(kj\)/, /^energy.*\(kj\)/],
  kcal: [/^energy.*with dietary fibre.*\(kcal\)/, /^energy.*\(kcal\)/],
  protein: [/^protein/],
  fat: [/^fat,? total/, /^total fat/],
  satFat: [/^total saturated fat/, /saturated fatty acids/, /^saturated fat/],
  carbs: [/^available carbohydrate, with sugar alcohols/, /^available carbohydrate/, /^carbohydrate/],
  sugars: [/^total sugars/],
  fibre: [/^total dietary fibre/, /dietary fibre \(g\)/],
  sodium: [/^sodium/],
}

/** Foods from AFCD's "Nutrient profiles" workbook: one row per food, nutrients as columns, per 100 g. */
export function parseAfcdXlsx(buf: Buffer): Food[] {
  const sheets = readXlsx(buf)
  const findHeader = (rows: string[][]) => rows.slice(0, 20).findIndex((r) => r.some((c) => /^food name/.test(norm(c))))
  // The per-100 g sheet: one named for it, not the per-100 mL one, else the first with a food name heading.
  const candidates = [...sheets.filter((s) => /100\s*g/i.test(s.name) && !/ml/i.test(s.name)), ...sheets]
  const sheet = candidates.find((s) => findHeader(s.rows) >= 0)
  if (!sheet) throw new FoodFormatError("The AFCD file's layout wasn't recognised: no sheet has a Food Name column.")
  const h = findHeader(sheet.rows)
  const heads = sheet.rows[h]!.map(norm)
  const col = (k: keyof typeof AFCD_COLUMNS) => {
    for (const re of AFCD_COLUMNS[k]) {
      const i = heads.findIndex((x) => re.test(x))
      if (i >= 0) return i
    }
    return -1
  }
  const at = Object.fromEntries((Object.keys(AFCD_COLUMNS) as (keyof typeof AFCD_COLUMNS)[]).map((k) => [k, col(k)])) as Record<keyof typeof AFCD_COLUMNS, number>
  const missing = (['key', 'name', 'protein', 'fat'] as const).filter((k) => at[k] < 0)
  if (missing.length || (at.kj < 0 && at.kcal < 0)) throw new FoodFormatError(`The AFCD file's layout wasn't recognised (no ${[...missing, ...(at.kj < 0 && at.kcal < 0 ? ['energy'] : [])].join(', ')} column).`)

  const out: Food[] = []
  for (const r of sheet.rows.slice(h + 1)) {
    const key = (r[at.key] ?? '').trim()
    const name = (r[at.name] ?? '').trim()
    if (!key || !name) continue
    const g = (k: Key) => (at[k] >= 0 ? num(r[at[k]]) : null)
    let kj = g('kj')
    let kcal = g('kcal')
    if (kcal === null && kj !== null) kcal = kj / KJ_PER_KCAL
    if (kj === null && kcal !== null) kj = kcal * KJ_PER_KCAL
    out.push({
      id: `afcd:${key}`,
      source: 'afcd',
      name,
      category: at.category >= 0 ? (r[at.category] ?? '').trim() || null : null,
      kj: round(kj, 0),
      kcal: round(kcal, 0),
      protein: round(g('protein')),
      fat: round(g('fat')),
      satFat: round(g('satFat')),
      carbs: round(g('carbs')),
      sugars: round(g('sugars')),
      fibre: round(g('fibre')),
      sodium: round(g('sodium'), 0),
    })
  }
  if (!out.length) throw new FoodFormatError('The AFCD file had no foods in it.')
  return out
}
