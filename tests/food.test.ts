import { deflateRawSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import type { Food } from '#/features/library/food/catalog'
import { FOOD_MIGRATIONS, FoodManager, ftsQuery, versionOf } from '#/features/library/food/food.server'
import { parseAfcdXlsx, parseCsv, parseUsdaZip, readXlsx, readZip } from '#/features/library/food/parse.server'
import { describeFood, foodTools } from '#/features/library/mcp.server'
import { migrate, openDatabase } from '#/platform/server/db.server'

/** A zip, deflated or stored, enough for the reader (it doesn't check CRCs). */
function makeZip(files: Record<string, string>, store = false): Buffer {
  const locals: Buffer[] = []
  const centrals: Buffer[] = []
  let offset = 0
  for (const [name, text] of Object.entries(files)) {
    const raw = Buffer.from(text)
    const data = store ? raw : deflateRawSync(raw)
    const n = Buffer.from(name)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(store ? 0 : 8, 8)
    local.writeUInt32LE(data.length, 18)
    local.writeUInt32LE(raw.length, 22)
    local.writeUInt16LE(n.length, 26)
    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(store ? 0 : 8, 10)
    central.writeUInt32LE(data.length, 20)
    central.writeUInt32LE(raw.length, 24)
    central.writeUInt16LE(n.length, 28)
    central.writeUInt32LE(offset, 42)
    locals.push(local, n, data)
    centrals.push(central, n)
    offset += 30 + n.length + data.length
  }
  const cd = Buffer.concat(centrals)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(Object.keys(files).length, 8)
  end.writeUInt16LE(Object.keys(files).length, 10)
  end.writeUInt32LE(cd.length, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, cd, end])
}

const USDA = makeZip({
  'FoodData_Central_sr_legacy_food_csv_2018-04/food.csv': `"fdc_id","data_type","description","food_category_id","publication_date"
"171287","sr_legacy_food","Egg, whole, raw, fresh","1","2019-04-01"
"173944","sr_legacy_food","Bananas, raw","9","2019-04-01"
"999","sample_food","Banana sample, lab","9","2019-04-01"
"175000","foundation_food","Oats, rolled, ""old fashioned""","8","2019-04-01"`,
  'FoodData_Central_sr_legacy_food_csv_2018-04/food_category.csv': `"id","code","description"
"1","0100","Dairy and Egg Products"
"8","0800","Breakfast Cereals"
"9","0900","Fruits and Fruit Juices"`,
  'FoodData_Central_sr_legacy_food_csv_2018-04/food_nutrient.csv': `"id","fdc_id","nutrient_id","amount","data_points"
"1","171287","1008","143","1"
"2","171287","1003","12.56","1"
"3","171287","1004","9.51","1"
"4","171287","1005","0.72","1"
"5","171287","1093","142","1"
"6","171287","1258","3.126","1"
"7","173944","1008","89","1"
"8","173944","1003","1.09","1"
"9","173944","1004","0.33","1"
"10","173944","1005","22.84","1"
"11","173944","2000","12.23","1"
"12","173944","1079","2.6","1"
"13","999","1008","5","1"
"14","175000","2047","379","1"
"15","175000","1050","67.7","1"
"16","175000","1085","6.5","1"
"17","175000","1004","","1"`,
})

function makeXlsx(sheetName: string, rows: (string | number)[][]): Buffer {
  const strings: string[] = []
  const sid = (s: string) => {
    const i = strings.indexOf(s)
    if (i >= 0) return i
    strings.push(s)
    return strings.length - 1
  }
  const col = (i: number) => String.fromCharCode(65 + (i % 26)).padStart(i >= 26 ? 2 : 1, String.fromCharCode(64 + Math.floor(i / 26)))
  const sheet = rows
    .map(
      (r, ri) =>
        `<row r="${ri + 1}">${r
          .map((v, ci) =>
            typeof v === 'number' ? `<c r="${col(ci)}${ri + 1}"><v>${v}</v></c>` : `<c r="${col(ci)}${ri + 1}" t="s"><v>${sid(v)}</v></c>`,
          )
          .join('')}</row>`,
    )
    .join('')
  const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;')
  return makeZip({
    'xl/workbook.xml': `<workbook xmlns:r="r"><sheets><sheet name="Notes" sheetId="1" r:id="rId1"/><sheet name="${sheetName}" sheetId="2" r:id="rId2"/></sheets></workbook>`,
    'xl/_rels/workbook.xml.rels': `<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Target="worksheets/sheet2.xml"/></Relationships>`,
    'xl/worksheets/sheet1.xml': `<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>About this file</t></is></c></row></sheetData></worksheet>`,
    'xl/worksheets/sheet2.xml': `<worksheet><sheetData>${sheet}</sheetData></worksheet>`,
    'xl/sharedStrings.xml': `<sst>${strings.map((s) => `<si><t>${esc(s)}</t></si>`).join('')}</sst>`,
  })
}

const AFCD = makeXlsx('All solids & liquids per 100 g', [
  ['AFCD Release 3 nutrient profiles'],
  [],
  ['Public Food Key', 'Classification', 'Food Name', 'Energy with dietary fibre, equated \n(kJ)', 'Protein \n(g)', 'Fat, total \n(g)', 'Total saturated fatty acids, equated (g)', 'Available carbohydrate, with sugar alcohols \n(g)', 'Total sugars (g)', 'Total dietary fibre \n(g)', 'Sodium (Na) \n(mg)'],
  ['F009525', '13101', 'Yeast extract spread, Vegemite', 739, 25.6, 0.6, 0.1, 13.1, 2.3, 8.1, 3300],
  ['F006134', '11401', 'Oats, rolled, uncooked', 1580, 12.1, 8, 1.4, 59, 1, 9.9, 4],
  ['F004321', '18101', 'Kangaroo, rump, raw', 418, 22.8, 0.6, '', 0, '', '', 46],
  ['', '', '', '', '', '', '', '', '', '', ''],
])

describe('readers', () => {
  it('reads stored and deflated zip entries', () => {
    expect(readZip(makeZip({ 'a.txt': 'hello' }, true)).get('a.txt')!().toString()).toBe('hello')
    expect(readZip(makeZip({ 'b/c.txt': 'x'.repeat(1000) })).get('b/c.txt')!().toString()).toBe('x'.repeat(1000))
    expect(() => readZip(Buffer.from('not a zip at all, sorry'))).toThrow(/zip/)
  })

  it('parses quoted CSV', () => {
    const rows: string[][] = []
    parseCsv('﻿"a","b, c"\r\n"say ""hi""","line\nbreak"\n', (r) => rows.push(r))
    expect(rows).toEqual([
      ['a', 'b, c'],
      ['say "hi"', 'line\nbreak'],
    ])
  })

  it('reads spreadsheet cells by column, with shared and inline strings', () => {
    const sheets = readXlsx(makeXlsx('S', [['x', 1, 'y & z']]))
    expect(sheets.map((s) => s.name)).toEqual(['Notes', 'S'])
    expect(sheets[0]!.rows).toEqual([['About this file']])
    expect(sheets[1]!.rows).toEqual([['x', '1', 'y & z']])
  })
})

describe('USDA FoodData Central', () => {
  const foods = parseUsdaZip(USDA, 'usda-sr')
  const byName = (n: string) => foods.find((f) => f.name.startsWith(n))!

  it('keeps foods, not lab samples, with their category', () => {
    expect(foods.map((f) => f.name).sort()).toEqual(['Bananas, raw', 'Egg, whole, raw, fresh', 'Oats, rolled, "old fashioned"'])
    expect(byName('Egg').category).toBe('Dairy and Egg Products')
    expect(byName('Egg').id).toBe('usda-sr:171287')
  })

  it('reads the macros per 100 g and works out kJ', () => {
    expect(byName('Egg')).toMatchObject({ kcal: 143, kj: 598, protein: 12.6, fat: 9.5, satFat: 3.1, carbs: 0.7, sodium: 142, sugars: null })
    expect(byName('Bananas')).toMatchObject({ kcal: 89, sugars: 12.2, fibre: 2.6 })
  })

  it("uses Foundation Foods' stand-in nutrients when the usual ones are missing", () => {
    expect(byName('Oats')).toMatchObject({ kcal: 379, carbs: 67.7, fat: 6.5 })
  })

  it('refuses a file that is not FoodData Central', () => {
    expect(() => parseUsdaZip(makeZip({ 'other.csv': 'a,b' }), 'usda-sr')).toThrow(/FoodData Central/)
  })
})

describe('AFCD', () => {
  const foods = parseAfcdXlsx(AFCD)

  it('finds the per-100 g sheet and its heading row, and reads each food', () => {
    expect(foods).toHaveLength(3)
    expect(foods[0]).toMatchObject({
      id: 'afcd:F009525',
      source: 'afcd',
      name: 'Yeast extract spread, Vegemite',
      kj: 739,
      kcal: 177,
      protein: 25.6,
      fat: 0.6,
      satFat: 0.1,
      carbs: 13.1,
      sugars: 2.3,
      fibre: 8.1,
      sodium: 3300,
    })
    expect(foods[2]).toMatchObject({ name: 'Kangaroo, rump, raw', satFat: null, fibre: null })
  })

  it('says so when the layout changes', () => {
    expect(() => parseAfcdXlsx(makeXlsx('per 100 g', [['Food Name', 'Something else'], ['x', '1']]))).toThrow(/layout wasn't recognised/)
  })
})

function manager(fetchImpl: typeof fetch = (async () => new Response('', { status: 404 })) as typeof fetch) {
  const db = openDatabase(':memory:')
  migrate(db, 'food-test', FOOD_MIGRATIONS)
  return new FoodManager(db, { log: () => {} }, fetchImpl)
}

describe('FoodManager', () => {
  it('saves a source and finds foods by name, best match first', () => {
    const m = manager()
    m.save('usda-sr', 'https://fdc.nal.usda.gov/x.zip', 10, parseUsdaZip(USDA, 'usda-sr'))
    m.save('afcd', 'https://www.foodstandards.gov.au/AFCD%20Release%203%20-%20Nutrient%20profiles.xlsx', 10, parseAfcdXlsx(AFCD))
    expect(m.count()).toBe(6)
    expect(m.search('banana')[0]!.name).toBe('Bananas, raw')
    expect(m.search('rolled oats').map((f) => f.source)).toEqual(['afcd', 'usda-sr'])
    expect(m.search('vegemite')[0]!.id).toBe('afcd:F009525')
    expect(m.search('kangaroos')[0]!.name).toMatch(/Kangaroo/)
    expect(m.search('')).toEqual([])
    const list = m.list()
    expect(list.sources.find((s) => s.id === 'afcd')).toMatchObject({ foods: 3, version: 'Release 3' })
    expect(list.sources.find((s) => s.id === 'usda-foundation')!.foods).toBeNull()
  })

  it('replaces a source on update and removes it cleanly', () => {
    const m = manager()
    m.save('usda-sr', 'u', 1, parseUsdaZip(USDA, 'usda-sr'))
    m.save('usda-sr', 'u', 1, parseUsdaZip(USDA, 'usda-sr').slice(0, 1))
    expect(m.count()).toBe(1)
    m.remove('usda-sr')
    expect(m.count()).toBe(0)
    expect(m.search('egg')).toEqual([])
  })

  it('downloads from the publisher, finding the newest file on its page', async () => {
    const asked: string[] = []
    const fetchImpl = (async (url: string) => {
      asked.push(url)
      if (url.endsWith('/download-datasets/'))
        return new Response('<a href="/fdc-datasets/FoodData_Central_foundation_food_csv_2026-04-30.zip"></a><a href="/fdc-datasets/FoodData_Central_foundation_food_csv_2026-10-29.zip"></a>')
      return new Response(new Uint8Array(USDA))
    }) as unknown as typeof fetch
    const m = manager(fetchImpl)
    m.enqueue(['usda-foundation', 'nope'])
    await m.idle()
    expect(asked.at(-1)).toBe('https://fdc.nal.usda.gov/fdc-datasets/FoodData_Central_foundation_food_csv_2026-10-29.zip')
    const s = m.list().sources.find((x) => x.id === 'usda-foundation')!
    expect(s).toMatchObject({ foods: 3, version: '2026-10-29', error: null, busy: false })
  })

  it('reports a failed download without crashing', async () => {
    const m = manager()
    m.enqueue(['usda-sr'])
    await m.idle()
    expect(m.list().sources.find((s) => s.id === 'usda-sr')!.error).toMatch(/404/)
  })

  it('makes safe full-text queries', () => {
    expect(ftsQuery('Chicken  breast, "cooked"')).toBe('"chicken"* "breast"* "cooked"*')
    expect(ftsQuery('!!')).toBeNull()
    expect(versionOf('https://x/FoodData_Central_sr_legacy_food_csv_2018-04.zip')).toBe('2018-04')
  })
})

describe('lookup_food', () => {
  const foods: Food[] = [...parseAfcdXlsx(AFCD), ...parseUsdaZip(USDA, 'usda-sr')]
  const lookup = foodTools({ search: (q) => foods.filter((f) => q.toLowerCase().split(' ').every((w) => f.name.toLowerCase().includes(w))) })[0]!

  it('gives per 100 g values, and for an amount', async () => {
    const text = await lookup.run({ food: 'oats', grams: 40 })
    expect(text).toContain('Oats, rolled, uncooked (AFCD, Australia)')
    expect(text).toContain('100 g: 1,580 kJ (378 kcal) · protein 12.1 g · fat 8 g (saturated 1.4 g) · carbohydrate 59 g (sugars 1 g) · fibre 9.9 g · sodium 4 mg')
    expect(text).toContain('40 g: 632 kJ (151 kcal) · protein 4.8 g')
    expect(text.length).toBeLessThan(3000)
  })

  it('falls back to single words, and says when nothing matches', async () => {
    expect(await lookup.run({ food: 'mashed banana' })).toContain('Bananas, raw')
    expect(await lookup.run({ food: 'dragonfruit' })).toMatch(/No food/)
    await expect(lookup.run({})).rejects.toThrow(/food/)
  })

  it('shows unmeasured values as ?', () => {
    expect(describeFood(foods.find((f) => f.name.startsWith('Kangaroo'))!)).toContain('fibre ? g'.replace(' g', ''))
  })
})
