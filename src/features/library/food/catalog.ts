/**
 * Food composition data the Library can save: what each food contains per
 * 100 g, from the agencies that measure it. Kept in Outpost's database (not as
 * books), so assistants can look foods up by name. Safe to import from the
 * browser: no server code here.
 */

export type FoodSourceId = 'afcd' | 'usda-foundation' | 'usda-sr'

export interface FoodSource {
  id: FoodSourceId
  title: string
  short: string
  summary: string
  publisher: string
  /** The file to fetch, used when `discover` finds nothing newer. */
  url: string
  /** A page listing the newest file; the first match of `pattern` on it wins. */
  discover?: { page: string; pattern: RegExp; pick?: 'newest' }
  format: 'usda-csv-zip' | 'afcd-xlsx'
  approxBytes: number
  approxFoods: number
  licence: string
  /** Where people can read about it. */
  info: string
}

export const FOOD_SOURCES: FoodSource[] = [
  {
    id: 'afcd',
    title: 'Australian Food Composition Database',
    short: 'AFCD',
    summary: 'About 1,600 foods measured in Australia, from Vegemite to kangaroo, with Australian names.',
    publisher: 'Food Standards Australia New Zealand',
    url: 'https://www.foodstandards.gov.au/sites/default/files/2025-12/AFCD%20Release%203%20-%20Nutrient%20profiles.xlsx',
    discover: {
      page: 'https://www.foodstandards.gov.au/science-data/food-nutrient-databases/afcd/data-files',
      pattern: /\/sites\/default\/files\/[^"'<>\s]*?Nutrient(?:%20|\s|_)profiles\.xlsx/i,
    },
    format: 'afcd-xlsx',
    approxBytes: 2_000_000,
    approxFoods: 1_588,
    licence: '© Food Standards Australia New Zealand, CC BY 4.0',
    info: 'https://www.foodstandards.gov.au/science-data/food-nutrient-databases/afcd',
  },
  {
    id: 'usda-sr',
    title: 'USDA Standard Reference (SR Legacy)',
    short: 'USDA SR',
    summary: 'About 7,800 everyday foods, raw and cooked: the classic reference. Final release, so it never changes.',
    publisher: 'US Department of Agriculture',
    url: 'https://fdc.nal.usda.gov/fdc-datasets/FoodData_Central_sr_legacy_food_csv_2018-04.zip',
    format: 'usda-csv-zip',
    approxBytes: 6_700_000,
    approxFoods: 7_793,
    licence: 'USDA FoodData Central, public domain',
    info: 'https://fdc.nal.usda.gov/',
  },
  {
    id: 'usda-foundation',
    title: 'USDA Foundation Foods',
    short: 'USDA Foundation',
    summary: 'A few hundred basic foods measured in detail, updated twice a year.',
    publisher: 'US Department of Agriculture',
    url: 'https://fdc.nal.usda.gov/fdc-datasets/FoodData_Central_foundation_food_csv_2026-10-29.zip',
    discover: {
      page: 'https://fdc.nal.usda.gov/download-datasets/',
      pattern: /\/fdc-datasets\/FoodData_Central_foundation_food_csv_\d{4}-\d{2}-\d{2}\.zip/g,
      pick: 'newest',
    },
    format: 'usda-csv-zip',
    approxBytes: 4_100_000,
    approxFoods: 400,
    licence: 'USDA FoodData Central, public domain',
    info: 'https://fdc.nal.usda.gov/',
  },
]

export const foodSource = (id: string): FoodSource | undefined => FOOD_SOURCES.find((s) => s.id === id)

/** Only these hosts are ever contacted for food data. */
export const FOOD_HOSTS: ReadonlySet<string> = new Set(FOOD_SOURCES.flatMap((s) => [new URL(s.url).hostname, ...(s.discover ? [new URL(s.discover.page).hostname] : [])]))

/** One food, per 100 g edible portion. Missing values are null. */
export interface Food {
  /** `<source>:<its own id>`, e.g. `usda-sr:171287`. */
  id: string
  source: FoodSourceId
  name: string
  category: string | null
  kj: number | null
  kcal: number | null
  protein: number | null
  fat: number | null
  satFat: number | null
  carbs: number | null
  sugars: number | null
  fibre: number | null
  /** Milligrams. */
  sodium: number | null
}

export interface FoodSourceState {
  id: FoodSourceId
  title: string
  summary: string
  publisher: string
  licence: string
  info: string
  approxBytes: number
  approxFoods: number
  /** Null until saved. */
  foods: number | null
  version: string | null
  fetchedAt: number | null
  busy: boolean
  error: string | null
}

export interface FoodData {
  sources: FoodSourceState[]
  foods: number
}
