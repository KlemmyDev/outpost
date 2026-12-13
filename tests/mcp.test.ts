import { describe, expect, it } from 'vitest'
import { cleanArticle } from '#/features/library/article.server'
import { findBook, libraryTools, pageSections, PART_CHARS, splitParts, type LibrarySource, type PageResult } from '#/features/library/mcp.server'
import type { Book, SearchHit } from '#/features/library/types'
import { handleBody, keyMatches, type McpTool } from '#/platform/server/mcp.server'

const book = (contentId: string, name: string, title: string): Book => ({
  contentId,
  name,
  title,
  flavour: 'maxi',
  summary: '',
  language: 'eng',
  category: '',
  articleCount: 1,
  mediaCount: 0,
  date: '2026-10-01',
  sizeBytes: 1,
  uuid: '',
  pictures: false,
})

const WIKI = book('wikipedia_en_all_maxi_2026-10', 'wikipedia_en_all', 'Wikipedia')
const MED = book('wikipedia_en_medicine_maxi_2026-09', 'wikipedia_en_medicine', 'WikiMed')
const GUIDES = book('au-guides', 'au-guides', 'Australian guides')
const MAP = book('maps_en_australia_2026-08', 'maps_en_australia', 'Map of Australia')

// A page shaped like mwoffliner's output, after Outpost's own cleaning.
const long = (word: string, n: number) => Array.from({ length: n }, (_, i) => `${word} sentence number ${i} goes here.`).join(' ')
const RAW = `<html><head><title>Snakebite</title></head><body>
<h1 id="firstHeading">Snakebite</h1>
<table class="infobox"><tr><th>Specialty</th><td>Toxicology</td></tr></table>
<div role="note" class="hatnote">For the film, see Snakebite (film).</div>
<p>A <b>snakebite</b> is an injury caused by the bite of a snake.<sup class="reference"><a href="#cite-1">[1]</a></sup></p>
<details data-level="2" open><summary class="section-heading"><h2 id="Signs_and_symptoms">Signs and symptoms</h2></summary>
<div><p>The most common symptom is fear.</p><ul><li>Pain</li><li>Swelling</li></ul></div></details>
<details data-level="2" open><summary class="section-heading"><h2 id="Treatment">Treatment</h2></summary>
<div><h3 id="First_aid">First aid</h3><ol><li>Keep still</li><li>Apply a pressure bandage</li></ol>
<p>${long('Treat', 300)}</p></div></details>
<details data-level="2"><summary class="section-heading"><h2 id="References">References</h2></summary>
<div><ol class="references"><li>A source</li></ol></div></details>
</body></html>`
const HTML = cleanArticle(RAW, WIKI.contentId, 'Snakebite').html

function fake(pages: Record<string, PageResult> = {}, hits: Record<string, SearchHit[]> = {}): LibrarySource {
  return {
    books: async () => [GUIDES, MAP, MED, WIKI],
    search: async (b, _q, n) => ({ total: (hits[b.contentId] ?? []).length, hits: (hits[b.contentId] ?? []).slice(0, n) }),
    suggest: async (b, q) => (b === WIKI ? [{ title: `${q} (title)`, path: 'Title' }] : []),
    page: async (_b, path) => pages[path] ?? { kind: 'missing', path },
  }
}

const hit = (b: Book, title: string, path: string, words: number | null = 500): SearchHit => ({ contentId: b.contentId, bookTitle: b.title, title, path, snippet: `About ${title}…`, words })
const tool = (tools: McpTool[], name: string) => tools.find((t) => t.name === name)!

describe('page text', () => {
  it('splits a page at its sections and leaves out references, infoboxes and notes', () => {
    const s = pageSections(HTML)
    expect(s.map((x) => x.title)).toEqual(['', 'Signs and symptoms', 'Treatment'])
    expect(s[0]!.blocks).toEqual(['A snakebite is an injury caused by the bite of a snake.'])
    expect(s[1]!.blocks).toEqual(['The most common symptom is fear.', '- Pain', '- Swelling'])
    expect(s[2]!.blocks.slice(0, 3)).toEqual(['### First aid', '1. Keep still', '2. Apply a pressure bandage'])
    const all = JSON.stringify(s)
    expect(all).not.toMatch(/Toxicology|film|\[1\]|A source/)
  })

  it('keeps small tables as rows', () => {
    const s = pageSections('<p>Doses:</p><table><tr><th>Age</th><th>Dose</th></tr><tr><td>Child</td><td>5 mL</td></tr></table>')
    expect(s[0]!.blocks).toEqual(['Doses:', 'Age | Dose\nChild | 5 mL'])
  })

  it('cuts long text into parts at paragraph breaks', () => {
    const parts = splitParts(['a'.repeat(30), 'b'.repeat(30), 'c'.repeat(30)], 70)
    expect(parts).toEqual([`${'a'.repeat(30)}\n\n${'b'.repeat(30)}`, 'c'.repeat(30)])
    const one = splitParts([long('x', 400)])
    expect(one.length).toBeGreaterThan(1)
    expect(one.every((p) => p.length <= PART_CHARS)).toBe(true)
    expect(one.join(' ').replace(/\s+/g, ' ')).toBe(long('x', 400))
  })
})

describe('findBook', () => {
  it('matches an id, a collection name or a title', () => {
    const books = [WIKI, MED, GUIDES]
    expect(findBook(books, WIKI.contentId)).toBe(WIKI)
    expect(findBook(books, 'wikipedia')).toBe(WIKI)
    expect(findBook(books, 'WikiMed')).toBe(MED)
    expect(findBook(books, 'australian')).toBe(GUIDES)
    expect(findBook(books, 'nope')).toBeNull()
  })
})

describe('search_library', () => {
  it('puts the guides first, skips map books and keeps the answer short', async () => {
    const src = fake({}, {
      [WIKI.contentId]: [hit(WIKI, 'Snakebite', 'Snakebite', 4200), hit(WIKI, 'Snake', 'Snake'), hit(WIKI, 'Antivenom', 'Antivenom')],
      [GUIDES.contentId]: [hit(GUIDES, 'Snake bite (ANZCOR 9.4.1)', 'anzcor-9-4-1', 900)],
    })
    const text = await tool(libraryTools(src, 'http://outpost'), 'search_library').run({ query: 'snake bite' })
    expect(text.indexOf('Australian guides')).toBeLessThan(text.indexOf('Wikipedia'))
    expect(text).toContain('- Snakebite · 4,200 words · path: Snakebite')
    expect(text).toContain(`(book: ${WIKI.contentId})`)
    expect(text).not.toContain('Map of Australia')
    expect(text.length).toBeLessThan(2000)
  })

  it('falls back to titles when nothing has a full-text match', async () => {
    const text = await tool(libraryTools(fake(), 'http://o'), 'search_library').run({ query: 'kookaburra' })
    expect(text).toContain('(titles only)')
    expect(text).toContain('kookaburra (title)')
  })

  it('names the books when asked for one that is not there', async () => {
    await expect(tool(libraryTools(fake(), 'http://o'), 'search_library').run({ query: 'x', book: 'cookbook' })).rejects.toThrow(/WikiMed/)
  })
})

describe('read_article', () => {
  const pages: Record<string, PageResult> = {
    Snakebite: { kind: 'html', path: 'Snakebite', title: 'Snakebite', html: HTML },
    Snake_bite: { kind: 'redirect', path: 'Snakebite' },
    'plan.pdf': { kind: 'file', path: 'plan.pdf', pdf: true },
    Short: { kind: 'html', path: 'Short', title: 'Short', html: '<p>Just this.</p><h2 id="a">More</h2><p>And this.</p>' },
  }
  const read = tool(libraryTools(fake(pages), 'http://outpost.lan'), 'read_article')

  it('gives the opening and numbered sections for a long page, following redirects', async () => {
    const text = await read.run({ book: 'wikipedia', path: 'Snake_bite' })
    expect(text).toContain('# Snakebite')
    expect(text).toContain('http://outpost.lan/library/read/wikipedia_en_all_maxi_2026-10/Snakebite')
    expect(text).toContain('A snakebite is an injury')
    expect(text).toMatch(/1\. Signs and symptoms \([\d,]+ words\)\n2\. Treatment \([\d,]+ words\)/)
    expect(text).not.toContain('References')
    expect(text).not.toContain('Treat sentence')
  })

  it('gives a short page whole', async () => {
    const text = await read.run({ book: WIKI.contentId, path: 'Short' })
    expect(text).toContain('Just this.\n\n## More\n\nAnd this.')
  })

  it('reads one section in parts that fit', async () => {
    const first = await read.run({ book: 'wikipedia', path: 'Snakebite', section: 2 })
    expect(first).toMatch(/Snakebite › Treatment \(part 1 of \d\)/)
    expect(first).toContain('read again with part: 2')
    expect(Buffer.byteLength(first)).toBeLessThan(8000)
    const second = await read.run({ book: 'wikipedia', path: 'Snakebite', section: 2, part: 2 })
    expect(second).toContain('part 2 of')
  })

  it('explains mistakes the model can fix', async () => {
    await expect(read.run({ book: 'wikipedia', path: 'Snakebite', section: 9 })).rejects.toThrow(/sections 0 to 2/)
    await expect(read.run({ book: 'wikipedia', path: 'Nope' })).rejects.toThrow(/search_library/)
    expect(await read.run({ book: 'wikipedia', path: 'plan.pdf' })).toContain('is a PDF')
  })
})

describe('MCP protocol', () => {
  const tools = libraryTools(fake({}, { [WIKI.contentId]: [hit(WIKI, 'Fire', 'Fire')] }), 'http://o')

  it('does the handshake and lists read-only tools', async () => {
    const init = (await handleBody({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }, tools, '1')) as {
      result: { protocolVersion: string; capabilities: unknown }
    }
    expect(init.result.protocolVersion).toBe('2025-06-18')
    expect(init.result.capabilities).toEqual({ tools: {} })
    expect(await handleBody({ jsonrpc: '2.0', method: 'notifications/initialized' }, tools, '1')).toBeNull()
    const list = (await handleBody({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, tools, '1')) as {
      result: { tools: { name: string; annotations: { readOnlyHint: boolean } }[] }
    }
    expect(list.result.tools.map((t) => t.name)).toEqual(['search_library', 'read_article'])
    expect(list.result.tools.every((t) => t.annotations.readOnlyHint)).toBe(true)
  })

  it('runs a tool, and reports a tool mistake as a tool error', async () => {
    const ok = (await handleBody({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'search_library', arguments: { query: 'fire' } } }, tools, '1')) as {
      result: { content: { text: string }[]; isError: boolean }
    }
    expect(ok.result.isError).toBe(false)
    expect(ok.result.content[0]!.text).toContain('Fire')
    const bad = (await handleBody({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'search_library', arguments: {} } }, tools, '1')) as {
      result: { isError: boolean }
    }
    expect(bad.result.isError).toBe(true)
    const unknown = (await handleBody({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'nope' } }, tools, '1')) as { error: { code: number } }
    expect(unknown.error.code).toBe(-32602)
  })

  it('answers batches', async () => {
    const out = (await handleBody([{ jsonrpc: '2.0', id: 1, method: 'ping' }, { jsonrpc: '2.0', method: 'notifications/x' }], tools, '1')) as unknown[]
    expect(out).toEqual([{ jsonrpc: '2.0', id: 1, result: {} }])
  })

  it('checks the key', () => {
    const req = (auth?: string) => new Request('http://o/api/mcp', { method: 'POST', headers: auth ? { Authorization: auth } : {} })
    expect(keyMatches(req('Bearer outpost_abc'), 'outpost_abc')).toBe(true)
    expect(keyMatches(req('Bearer outpost_abd'), 'outpost_abc')).toBe(false)
    expect(keyMatches(req('Bearer outpost_ab'), 'outpost_abc')).toBe(false)
    expect(keyMatches(req(), 'outpost_abc')).toBe(false)
    expect(keyMatches(req('Bearer anything'), null)).toBe(false)
  })
})
