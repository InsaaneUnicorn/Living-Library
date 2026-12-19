import Papa from 'papaparse'
import { binderSortFields } from './binder'
import type { OwnedFinish } from './binder'
import { defaultPreferences } from './preferences'
import type { ImportedImage, Preferences } from './preferences'

export type BinderFileFormat = 'json' | 'csv'
export type BinderFileCard = {
  scryfallId: string
  slot: number | null
  quantity: number
  finish: OwnedFinish
  condition: string
  tags: string[]
  language?: string
}
export type BinderFile = {
  version: 1
  name: string
  reservedSpreads: number
  preferences: Preferences
  cards: BinderFileCard[]
}

const csvColumns = ['record', 'scryfall_id', 'slot', 'quantity', 'finish', 'condition_json', 'tags_json', 'binder_json']
const maxSlot = 31_999_999
const languageCode = /^[a-z]{2,3}$/
export const maxBinderFileSize = 10 * 1024 * 1024

export function serializeBinder(file: BinderFile, format: BinderFileFormat) {
  if (format === 'json') return JSON.stringify(file, null, 2)
  const { cards, ...metadata } = file
  const hasLanguage = cards.some((card) => card.language !== undefined)
  const columns = hasLanguage ? [...csvColumns, 'language'] : csvColumns
  // JSON cells preserve arbitrary labels and line breaks without creating spreadsheet formulas.
  return Papa.unparse([columns, ['binder', '', '', '', '', '', '', JSON.stringify(metadata), ...(hasLanguage ? [''] : [])],
    ...cards.map((card) => [
      'card', card.scryfallId, card.slot ?? '', card.quantity, card.finish,
      JSON.stringify(card.condition), JSON.stringify(card.tags), '', ...(hasLanguage ? [card.language ?? ''] : []),
    ]),
  ], { escapeFormulae: true })
}

function parseBinderCsv(header: string[], [metadata, ...cards]: string[][]): unknown {
  const hasLanguage = header.length === csvColumns.length + 1 && header.at(-1) === 'language'
  if ((!hasLanguage && header.length !== csvColumns.length) ||
      !csvColumns.every((column, index) => column === header[index]) ||
      metadata?.length !== header.length || metadata[0] !== 'binder') {
    throw new Error('Choose a Living Library binder CSV with its original headers.')
  }
  return {
    ...JSON.parse(metadata[7]),
    cards: cards.map((row) => {
      if (row[0] !== 'card' || row.length !== header.length) throw new Error('A CSV card row is malformed.')
      return {
        scryfallId: row[1], slot: row[2] === '' ? null : Number(row[2]), quantity: Number(row[3]),
        finish: row[4], condition: JSON.parse(row[5]), tags: JSON.parse(row[6]),
        ...(hasLanguage && row[8] ? { language: row[8] } : {}),
      }
    }),
  }
}

const collectionFinishes = new Map<string, OwnedFinish>([
  ['', 'unspecified'], ['normal', 'nonfoil'], ['nonfoil', 'nonfoil'], ['non-foil', 'nonfoil'],
  ['false', 'nonfoil'], ['no', 'nonfoil'], ['0', 'nonfoil'],
  ['foil', 'foil'], ['true', 'foil'], ['yes', 'foil'], ['1', 'foil'],
  ['etched', 'etched'], ['etched foil', 'etched'], ['foil etched', 'etched'],
])
const collectionLanguages = new Map([['jp', 'ja'], ['kr', 'ko'], ['cs', 'zhs'], ['ct', 'zht']])

function parseCollectionCsv(header: string[], rows: string[][], filename: string): BinderFile {
  const columns = header.map((column) => column.trim().toLowerCase())
  const idColumn = columns.indexOf('scryfall id')
  const quantityColumn = columns.indexOf('quantity')
  if (idColumn === -1 || quantityColumn === -1) {
    throw new Error('Choose a Living Library binder export or an Archidekt collection CSV with Quantity and Scryfall ID selected.')
  }
  const finishColumn = columns.indexOf(columns.includes('finish') ? 'finish' : 'foil')
  const conditionColumn = columns.indexOf('condition')
  const tagsColumn = columns.indexOf('tags')
  const languageColumn = columns.indexOf('language')
  const slotColumn = columns.indexOf('slot')
  if (!rows.length) throw new Error('This collection CSV has no card entries.')

  const occupiedSlots = new Set<number>()
  const cards = rows.map((row, index): BinderFileCard => {
    const record = `CSV record ${index + 2}`
    if (row.length !== header.length) throw new Error(`${record} has the wrong number of columns.`)
    const scryfallId = row[idColumn].trim().toLowerCase()
    if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(scryfallId)) {
      throw new Error(`${record} needs a valid Scryfall ID.`)
    }
    const rawQuantity = row[quantityColumn].trim()
    const quantity = Number(rawQuantity)
    if (!/^\d+$/.test(rawQuantity) || !isInteger(quantity, 1, Number.MAX_SAFE_INTEGER)) {
      throw new Error(`${record} needs a positive whole-number quantity.`)
    }
    const finish = collectionFinishes.get((row[finishColumn] ?? '').trim().toLowerCase())
    if (!finish) throw new Error(`${record} has an unrecognized finish.`)
    const rawSlot = row[slotColumn]?.trim()
    const slot = rawSlot ? Number(rawSlot) : null
    if (slot !== null) {
      if (!/^\d+$/.test(rawSlot ?? '') || !isInteger(slot, 0, maxSlot)) {
        throw new Error(`${record} needs a valid zero-based Slot number.`)
      }
      if (occupiedSlots.has(slot)) throw new Error(`${record} has a Slot already used by another card.`)
      occupiedSlots.add(slot)
    }
    const condition = row[conditionColumn]?.trim() || 'unspecified'
    const tags = (row[tagsColumn] ?? '').split(',').map((tag) => tag.trim()).filter(Boolean)
    const rawLanguage = row[languageColumn]?.trim().toLowerCase()
    const language = rawLanguage && (collectionLanguages.get(rawLanguage) ?? rawLanguage)
    const card = { scryfallId, slot, quantity, finish, condition, tags, ...(language ? { language } : {}) }
    if (!isCard(card)) throw new Error(`${record} has an invalid condition, tag, or language.`)
    return card
  })

  // Reserve every supplied slot before filling gaps in file order.
  let nextSlot = 0
  for (const card of cards) {
    if (card.slot !== null) continue
    while (occupiedSlots.has(nextSlot)) nextSlot++
    card.slot = nextSlot++
  }
  const name = filename.replace(/\.csv$/i, '').trim().slice(0, 60).trimEnd() || 'Archidekt Collection'
  const preferences = { ...defaultPreferences, coverTitle: name.slice(0, 40).trimEnd() }
  return { version: 1, name, reservedSpreads: 1, preferences, cards }
}

function parseCsv(text: string, filename: string): unknown {
  const { data: [header, ...rows], errors } = Papa.parse<string[]>(text, { delimiter: ',', skipEmptyLines: 'greedy' })
  if (errors.length) throw new Error('This CSV contains malformed data.')
  if (!header) throw new Error('This CSV is empty.')
  return header[0] === 'record' ? parseBinderCsv(header, rows) : parseCollectionCsv(header, rows, filename)
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isText(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.length <= max
}

function isInteger(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max
}

function isOneOf(value: unknown, choices: string[]) {
  return typeof value === 'string' && choices.includes(value)
}

function isImage(value: unknown): value is ImportedImage {
  return isObject(value) && isText(value.name, 1024) && isText(value.src, 200_000) &&
    /^data:image\/(?:png|jpeg|webp);base64,[a-z0-9+/]+=*$/i.test(value.src)
}

function isPreferences(value: unknown): value is Preferences {
  if (!isObject(value) || !isInteger(value.rows, 2, 4) || !isInteger(value.columns, 2, 4) ||
      !isInteger(value.spreads, 1, 1_000_000) || !isText(value.coverTitle, 40) ||
      !isOneOf(value.siteTheme, ['dark', 'light', 'forest']) ||
      !isOneOf(value.binderTheme, ['slate', 'burgundy', 'evergreen']) ||
      !isOneOf(value.binding, ['stitched', 'rings', 'plain']) || !isObject(value.coverImages) ||
      !Object.entries(value.coverImages).every(([side, image]) => isOneOf(side, ['front', 'back']) && isImage(image))) return false

  if (!Array.isArray(value.stickers) || value.stickers.length > 18 || !value.stickers.every((sticker: unknown) =>
    isObject(sticker) && isText(sticker.id, 60) && isText(sticker.text, 1024) &&
    isInteger(sticker.position, 0, 8) && isOneOf(sticker.side, ['front', 'back']) &&
    (sticker.image === undefined || isImage(sticker.image)))) return false

  const sorting = value.binderSorting
  return isObject(sorting) && isText(sorting.prioritizedTags, maxBinderFileSize) &&
    Array.isArray(sorting.rules) && sorting.rules.length >= 1 && sorting.rules.length <= Object.keys(binderSortFields).length &&
    sorting.rules.every((rule: unknown) => isObject(rule) && typeof rule.field === 'string' &&
      Object.hasOwn(binderSortFields, rule.field) && isOneOf(rule.direction, ['asc', 'desc'])) &&
    new Set(sorting.rules.map((rule) => rule.field)).size === sorting.rules.length
}

function isCard(value: unknown): value is BinderFileCard {
  return isObject(value) && isText(value.scryfallId, 100) && /^[a-z0-9][a-z0-9-]*$/i.test(value.scryfallId) &&
    (value.slot === null || isInteger(value.slot, 0, maxSlot)) &&
    isInteger(value.quantity, 1, Number.MAX_SAFE_INTEGER) &&
    isOneOf(value.finish, ['foil', 'nonfoil', 'etched', 'unspecified']) && isText(value.condition, 100) &&
    (value.language === undefined || (typeof value.language === 'string' && languageCode.test(value.language))) &&
    Array.isArray(value.tags) && value.tags.every((tag: unknown) => isText(tag, 40) && tag.trim().length > 0)
}

export function parseBinder(text: string, format: BinderFileFormat, filename = ''): BinderFile {
  let value: unknown
  try {
    value = format === 'csv' ? parseCsv(text, filename) : JSON.parse(text)
  } catch (error) {
    if (error instanceof SyntaxError) throw new Error('This file contains invalid binder data.', { cause: error })
    throw error
  }
  if (!isObject(value) || value.version !== 1 || !isText(value.name, 60) || !value.name.trim()) {
    throw new Error('Choose a Living Library binder export with a valid name and version.')
  }
  if (!isPreferences(value.preferences) || !isInteger(value.reservedSpreads, 1, 1_000_000)) {
    throw new Error('This file contains invalid binder settings.')
  }
  if (!Array.isArray(value.cards) || !value.cards.every(isCard)) {
    throw new Error('This file contains invalid card entries.')
  }
  const slots = value.cards.flatMap((card) => card.slot === null ? [] : [card.slot])
  if (new Set(slots).size !== slots.length) throw new Error('Two cards in this file use the same pocket.')
  return { version: 1, name: value.name.trim(), preferences: value.preferences,
    reservedSpreads: value.reservedSpreads, cards: value.cards }
}
