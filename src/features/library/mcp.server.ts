import type { ChildNode, Element } from 'domhandler'
import { parseDocument } from 'htmlparser2'
import { ToolError, type McpTool } from '#/platform/server/mcp.server'
import { cleanArticle, encodePath } from './article.server'
import type { Food } from './food/catalog'
import { GUIDES_BOOK } from './guides/catalog'
import type { Library } from './server'
import { isAppBook, type Book, type SearchHit } from './types'

/**
 * The Library's tools for assistants (Quill). Two tools, kept small so they
 * cost little context on a local model:
 *
 * - `search_library` finds pages across every book (or one), with a line of
 *   text and the word count for each, so the model can judge length first.
 * - `read_article` gives a page's opening and its sections; a section is then
 *   read on its own, in parts if it's long.
 *
 * Every answer stays under about 6 KB (Quill keeps 8 KB of a tool's answer).
 * Pages read here aren't added to the Library's history.
 */

/** Characters of article text in one answer. Under Quill's 8 KB, leaving room for accents and headings. */
export const PART_CHARS = 5000
/** Characters of the opening shown with a page's sections. */
const LEAD_CHARS = 2400
const SNIPPET_CHARS = 180
const HITS_PER_BOOK = 3
const HITS_ONE_BOOK = 8
const MAX_HITS = 10

/** Sections that are only lists of sources and links. */
const SKIP_SECTIONS = /^(references|external links|see also|notes|further reading|bibliography|sources|citations|footnotes|notes and references|works cited)$/i
/** Elements whose text isn't reading matter for a model. */
const DROP_CLASSES = /\b(reference|references|reflist|mw-references-wrap|hatnote|infobox|sidebar|metadata|ambox|navbox|vertical-navbox|thumb|gallery|mw-cite-backlink|oz-hidden|noprint)\b/

export type PageResult =
  | { kind: 'html'; path: string; title: string; html: string }
  | { kind: 'redirect'; path: string }
  | { kind: 'file'; path: string; pdf: boolean }
  | { kind: 'missing'; path: string }

/** What the tools need from the Library; small so tests can fake it. */
export interface LibrarySource {
  books(): Promise<Book[]>
  search(book: Book, query: string, count: number): Promise<{ total: number; hits: SearchHit[] }>
  suggest(book: Book, query: string, count: number): Promise<{ title: string; path: string }[]>
  page(book: Book, path: string): Promise<PageResult>
}

export function librarySource(library: Library): LibrarySource {
  return {
    books: () => library.books(),
    async search(book, query, count) {
      return book.contentId === GUIDES_BOOK ? library.guides.search(query, 0, count) : library.kiwix.search(book.contentId, query, 0, count)
    },
    async suggest(book, query, count) {
      return book.contentId === GUIDES_BOOK ? library.guides.suggest(query, count) : library.kiwix.suggest(book.contentId, query, count)
    },
    async page(book, path) {
      if (book.contentId === GUIDES_BOOK) {
        const r = await library.guides.article(path)
        if (r.kind === 'article') return { kind: 'html', path: r.path, title: r.title, html: r.html }
        if (r.kind === 'file') return { kind: 'file', path, pdf: r.pdf ?? false }
        return r.kind === 'redirect' ? r : { kind: 'missing', path }
      }
      const r = await library.readPage(book.contentId, path)
      if (r.kind !== 'page') return r.kind === 'missing' ? { kind: 'missing', path: r.path } : r
      const a = cleanArticle(r.body, book.contentId, r.path)
      return { kind: 'html', path: r.path, title: a.title || r.path.replace(/_/g, ' '), html: a.html }
    },
  }
}

// Turning a page into plain text, split at its sections.

export interface Section {
  /** '' for the opening, before the first heading. */
  title: string
  blocks: string[]
}

const BLOCK = new Set(['p', 'div', 'section', 'details', 'summary', 'blockquote', 'dl', 'dd', 'dt', 'ul', 'ol', 'pre', 'figure', 'article', 'header', 'footer', 'main', 'aside', 'center'])

const isElement = (n: ChildNode): n is Element => n.type === 'tag' || n.type === 'script' || n.type === 'style'

function textOf(n: ChildNode): string {
  if (n.type === 'text') return n.data
  if (!isElement(n) || dropped(n)) return ''
  return n.children.map(textOf).join('')
}

function dropped(el: Element): boolean {
  if (el.name === 'img' || el.name === 'style' || el.name === 'script' || el.name === 'figcaption') return true
  if (el.name === 'sup' && /\breference\b/.test(el.attribs.class ?? '')) return true
  return DROP_CLASSES.test(el.attribs.class ?? '')
}

const squash = (s: string) => s.replace(/[ \t\r\f\v ]+/g, ' ').replace(/ *\n */g, '\n').trim()

/** A page's text, as its opening and its h2 sections, without references, infoboxes or pictures. */
export function pageSections(html: string): Section[] {
  const sections: Section[] = [{ title: '', blocks: [] }]
  let buf = ''
  const flush = () => {
    const t = squash(buf)
    if (t) sections[sections.length - 1]!.blocks.push(t)
    buf = ''
  }
  const walk = (n: ChildNode, list: { ordered: boolean; n: number } | null) => {
    if (n.type === 'text') {
      buf += n.data
      return
    }
    if (!isElement(n) || dropped(n)) return
    const tag = n.name
    if (tag === 'h2') {
      flush()
      sections.push({ title: squash(textOf(n)), blocks: [] })
      return
    }
    if (/^h[3-6]$/.test(tag)) {
      flush()
      const t = squash(textOf(n))
      if (t) sections[sections.length - 1]!.blocks.push(`### ${t}`)
      return
    }
    if (tag === 'br') {
      buf += '\n'
      return
    }
    if (tag === 'table') {
      flush()
      const rows = tableRows(n)
      if (rows) sections[sections.length - 1]!.blocks.push(rows)
      return
    }
    if (tag === 'li') {
      flush()
      buf = list?.ordered ? `${++list.n}. ` : '- '
      for (const c of n.children) walk(c, null)
      flush()
      return
    }
    const block = BLOCK.has(tag)
    if (block) flush()
    const inner = tag === 'ol' ? { ordered: true, n: Number(n.attribs.start ?? 1) - 1 } : tag === 'ul' ? { ordered: false, n: 0 } : list
    for (const c of n.children) walk(c, inner)
    if (block) flush()
  }
  for (const n of parseDocument(html).children) walk(n, null)
  flush()
  return sections.filter((s) => s.title === '' || (s.blocks.length > 0 && !SKIP_SECTIONS.test(s.title)))
}

/** A table as `a | b | c` rows, for the small tables in guides; long ones are cut. */
function tableRows(table: Element): string {
  const rows: string[] = []
  const visit = (n: ChildNode) => {
    if (!isElement(n) || dropped(n)) return
    if (n.name === 'tr') {
      const cells = n.children.filter((c): c is Element => isElement(c) && (c.name === 'td' || c.name === 'th')).map((c) => squash(textOf(c)).replace(/\n/g, ' '))
      if (cells.some(Boolean)) rows.push(cells.join(' | '))
      return
    }
    for (const c of n.children) visit(c)
  }
  visit(table)
  return rows.length > 25 ? `${rows.slice(0, 25).join('\n')}\n(${rows.length - 25} more rows)` : rows.join('\n')
}

const words = (s: Section) => s.blocks.join(' ').split(/\s+/).filter(Boolean).length
const sectionText = (s: Section) => s.blocks.join('\n\n')

/** Splits text into parts of at most `max` characters, at paragraph breaks where it can. */
export function splitParts(blocks: string[], max = PART_CHARS): string[] {
  const parts: string[] = []
  let cur = ''
  const push = (b: string) => {
    if (cur && cur.length + 2 + b.length > max) {
      parts.push(cur)
      cur = ''
    }
    cur = cur ? `${cur}\n\n${b}` : b
  }
  for (const b of blocks) {
    if (b.length <= max) {
      push(b)
      continue
    }
    // One very long paragraph: cut at sentence ends, or spaces if it must.
    let rest = b
    while (rest.length > max) {
      const window = rest.slice(0, max)
      const sentence = window.lastIndexOf('. ')
      const space = window.lastIndexOf(' ')
      const cut = sentence > max / 2 ? sentence + 1 : space > 0 ? space : max
      push(rest.slice(0, cut).trim())
      rest = rest.slice(cut).trim()
    }
    if (rest) push(rest)
  }
  if (cur) parts.push(cur)
  return parts.length ? parts : ['']
}

// The tools.

const fmt = (n: number) => n.toLocaleString('en-AU')

function clip(s: string, max: number): string {
  const flat = s.replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max - 1).trimEnd()}…` : flat
}

/** A book from what the model wrote: its id, its collection name, or its title. */
export function findBook(books: Book[], q: string): Book | null {
  const s = q.trim().toLowerCase()
  if (!s) return null
  return (
    books.find((b) => b.contentId.toLowerCase() === s) ??
    books.find((b) => b.name.toLowerCase() === s || b.title.toLowerCase() === s) ??
    books.find((b) => b.contentId.toLowerCase().startsWith(s) || b.name.toLowerCase().startsWith(s)) ??
    books.find((b) => b.title.toLowerCase().includes(s)) ??
    null
  )
}

const shelf = (books: Book[]) => books.map((b) => `${b.title} (${b.contentId})`).join(', ')

const str = (v: unknown) => (typeof v === 'string' ? v.trim() : typeof v === 'number' ? String(v) : '')

export function libraryTools(src: LibrarySource, origin: string): McpTool[] {
  const readable = async () => (await src.books()).filter((b) => !isAppBook(b))
  const link = (book: Book, path: string) => `${origin}/library/read/${encodeURIComponent(book.contentId)}/${encodePath(path)}`

  async function bookOrThrow(q: string): Promise<Book> {
    const books = await readable()
    const book = findBook(books, q)
    if (!book) throw new ToolError(`There's no book called “${q}” in the library. The books are: ${shelf(books) || 'none yet'}.`)
    return book
  }

  const search: McpTool = {
    name: 'search_library',
    readOnly: true,
    description:
      "Search Outpost's offline library: Wikipedia, WikiMed (medicine), Australian first aid and emergency guides, Wikivoyage, cookbooks and whatever else is installed. Returns matching pages with a line of text and their length. Then use read_article with a result's book and path.",
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'What to look for, in a few words.' },
        book: { type: 'string', description: 'Search only this book: its id or name, e.g. "wikipedia" or "wikimed". Leave out to search every book.' },
      },
      required: ['query'],
    },
    async run(args) {
      const query = str(args.query).slice(0, 200)
      if (!query) throw new ToolError('Say what to search for in query.')
      const books = str(args.book) ? [await bookOrThrow(str(args.book))] : await readable()
      if (!books.length) return 'The library has no books yet. They can be added in Outpost under Library › Sources.'
      const per = books.length === 1 ? HITS_ONE_BOOK : HITS_PER_BOOK
      let groups = await Promise.all(
        books.map(async (book) => {
          try {
            const r = await src.search(book, query, per)
            return { book, total: r.total, hits: r.hits.map((h) => ({ title: h.title, path: h.path, snippet: h.snippet, words: h.words })) }
          } catch {
            return { book, total: 0, hits: [] }
          }
        }),
      )
      let note = ''
      if (groups.every((g) => g.hits.length === 0)) {
        // Some books have no full-text index; titles still match.
        groups = await Promise.all(
          books.map(async (book) => {
            const list = await src.suggest(book, query, per).catch(() => [])
            return { book, total: list.length, hits: list.map((s) => ({ title: s.title, path: s.path, snippet: '', words: null as number | null })) }
          }),
        )
        note = ' (titles only)'
      }
      groups = groups
        .filter((g) => g.hits.length)
        .sort((a, b) => Number(b.book.contentId === GUIDES_BOOK) - Number(a.book.contentId === GUIDES_BOOK) || b.total - a.total)
      if (!groups.length) return `Nothing in the library matches “${query}”. Try other words${books.length === 1 ? ', or leave out book to search every book' : ''}.`
      const lines = [`Results for “${query}”${note}:`]
      let shown = 0
      for (const g of groups) {
        if (shown >= MAX_HITS) break
        lines.push('', `${g.book.title} (book: ${g.book.contentId}), ${fmt(g.total)} match${g.total === 1 ? '' : 'es'}`)
        for (const h of g.hits) {
          if (shown >= MAX_HITS) break
          shown++
          lines.push(`- ${h.title}${h.words ? ` · ${fmt(h.words)} words` : ''} · path: ${h.path}`)
          if (h.snippet) lines.push(`  ${clip(h.snippet, SNIPPET_CHARS)}`)
        }
      }
      return lines.join('\n')
    },
  }

  const read: McpTool = {
    name: 'read_article',
    readOnly: true,
    description:
      'Read a page from the library, using the book and path from search_library. Without section it gives the opening and a numbered list of sections (or the whole page if it is short). Then read one section by its number. Long sections come in parts.',
    inputSchema: {
      type: 'object',
      properties: {
        book: { type: 'string', description: 'The book from search_library, e.g. "wikipedia_en_all_maxi_2026-10".' },
        path: { type: 'string', description: 'The page path from search_library.' },
        section: { type: 'integer', minimum: 0, description: 'Section number from the list; 0 is the opening. Leave out for the overview.' },
        part: { type: 'integer', minimum: 1, description: 'Which part of a long section, from 1.' },
      },
      required: ['book', 'path'],
    },
    async run(args) {
      const book = await bookOrThrow(str(args.book))
      let path = str(args.path).replace(/^\/+/, '')
      let page = await src.page(book, path)
      for (let hops = 0; page.kind === 'redirect' && hops < 3; hops++) {
        path = page.path
        page = await src.page(book, path)
      }
      if (page.kind === 'missing' || page.kind === 'redirect')
        throw new ToolError(`${book.title} has no page at “${path}”. Use search_library to find the right path.`)
      if (page.kind === 'file')
        return `“${path}” in ${book.title} is ${page.pdf ? 'a PDF' : 'a file'}, not a page, so it can't be read as text here. It opens in Outpost: ${link(book, path)}`

      const sections = pageSections(page.html)
      const total = sections.reduce((n, s) => n + words(s), 0)
      const head = `# ${page.title}\n${book.title} · ${fmt(total)} words · ${link(book, page.path)}`
      const sectionArg = args.section === undefined || args.section === null || args.section === '' ? null : Number(args.section)

      if (sectionArg === null) {
        const all = sections.map((s) => (s.title ? `## ${s.title}\n\n${sectionText(s)}` : sectionText(s))).filter(Boolean).join('\n\n')
        if (all.length <= PART_CHARS) return `${head}\n\n${all || '(This page has no text.)'}`
        const lead = sectionText(sections[0]!)
        const leadText = lead.length > LEAD_CHARS ? `${splitParts(sections[0]!.blocks, LEAD_CHARS)[0]}\n\n(The opening continues: read section 0.)` : lead
        const list = sections.slice(1).map((s, i) => `${i + 1}. ${s.title} (${fmt(words(s))} words)`)
        return `${head}\n\n${leadText || '(No opening text.)'}\n\nSections, read one with section: <number>:\n${list.join('\n')}`
      }

      if (!Number.isInteger(sectionArg) || sectionArg < 0 || sectionArg >= sections.length)
        throw new ToolError(`“${page.title}” has sections 0 to ${sections.length - 1}. Leave out section to see the list.`)
      const s = sections[sectionArg]!
      const parts = splitParts(s.blocks)
      const part = args.part === undefined || args.part === null ? 1 : Number(args.part)
      if (!Number.isInteger(part) || part < 1 || part > parts.length) throw new ToolError(`That section has ${parts.length} part${parts.length === 1 ? '' : 's'}.`)
      const name = s.title || 'Opening'
      const label = parts.length > 1 ? ` (part ${part} of ${parts.length})` : ''
      const more = part < parts.length ? `\n\n(More follows: read again with part: ${part + 1}.)` : ''
      return `# ${page.title} › ${name}${label}\n${book.title} · ${link(book, page.path)}\n\n${parts[part - 1] || '(This section has no text.)'}${more}`
    },
  }

  return [search, read]
}

// Food data

/** What the food tool needs from the Library; small so tests can fake it. */
export interface FoodLookup {
  search(q: string, limit: number): Food[]
}

const SOURCE_LABEL: Record<Food['source'], string> = { afcd: 'AFCD, Australia', 'usda-sr': 'USDA', 'usda-foundation': 'USDA Foundation' }

const g = (n: number | null, unit = 'g') => (n === null ? '?' : `${Number.isInteger(n) ? n : n.toFixed(1)} ${unit}`)

/** One food's values, for 100 g or scaled to `grams`. */
export function describeFood(f: Food, grams = 100): string {
  const k = grams / 100
  const s = (n: number | null, places = 1) => (n === null ? null : Math.round(n * k * 10 ** places) / 10 ** places)
  const energy = f.kj === null && f.kcal === null ? 'energy ?' : `${fmt(s(f.kj, 0) ?? 0)} kJ (${fmt(s(f.kcal, 0) ?? 0)} kcal)`
  const fat = `fat ${g(s(f.fat))}${f.satFat !== null ? ` (saturated ${g(s(f.satFat))})` : ''}`
  const carbs = `carbohydrate ${g(s(f.carbs))}${f.sugars !== null ? ` (sugars ${g(s(f.sugars))})` : ''}`
  return `${energy} · protein ${g(s(f.protein))} · ${fat} · ${carbs} · fibre ${g(s(f.fibre))} · sodium ${g(s(f.sodium, 0), 'mg')}`
}

export function foodTools(food: FoodLookup): McpTool[] {
  return [
    {
      name: 'lookup_food',
      readOnly: true,
      description:
        "Look up what a food contains: energy (kJ and kcal), protein, fat, carbohydrate, sugars, fibre and sodium, per 100 g, from the Australian Food Composition Database and USDA's data. Give a plain food name, like \"rolled oats\" or \"banana raw\", not a recipe or brand. Add grams to get the values for that amount. Look up each ingredient of a meal separately and add them up.",
      inputSchema: {
        type: 'object',
        properties: {
          food: { type: 'string', description: 'A food, in a few words, e.g. "chicken breast cooked".' },
          grams: { type: 'number', minimum: 1, maximum: 5000, description: 'How much was eaten, in grams. Leave out for per 100 g.' },
        },
        required: ['food'],
      },
      async run(args) {
        const q = str(args.food).slice(0, 120)
        if (!q) throw new ToolError('Say which food in food.')
        const grams = typeof args.grams === 'number' && args.grams > 0 && args.grams <= 5000 ? args.grams : null
        let hits = food.search(q, 6)
        // Nothing with every word: try the longest words on their own.
        if (!hits.length) {
          const words = q.split(/\s+/).filter((w) => w.length > 2).sort((a, b) => b.length - a.length)
          for (const w of words.slice(0, 2)) {
            hits = food.search(w, 6)
            if (hits.length) break
          }
        }
        if (!hits.length) return `No food in Outpost's food data matches “${q}”. Try a simpler name, like the main ingredient.`
        const lines = [`Foods matching “${q}”, per 100 g${grams ? `, then for ${fmt(grams)} g` : ''}. Pick the closest:`]
        hits.forEach((f, i) => {
          lines.push('', `${i + 1}. ${f.name} (${SOURCE_LABEL[f.source]})`, `   100 g: ${describeFood(f)}`)
          if (grams) lines.push(`   ${fmt(grams)} g: ${describeFood(f, grams)}`)
        })
        lines.push('', 'Values are typical averages; "?" means not measured.')
        return lines.join('\n')
      },
    },
  ]
}
