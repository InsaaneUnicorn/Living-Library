import sqlite3InitModule from '@sqlite.org/sqlite-wasm'
import type { Database } from '@sqlite.org/sqlite-wasm'
import { binderSpreadSize, defaultBinderId, defaultBinderSorting, defaultFilters } from './binder'
import type { BinderFilters, BinderRemoval, BinderSortRule, CatalogRequest, OwnedFinish, PrintingDetails, View } from './binder'
import type { BinderFile, BinderFileCard } from './binderTransfer'

type ImageUris = Record<string, string>

type ScryfallCard = {
  id: string
  name: string
  set: string
  set_name: string
  collector_number: string
  lang: string
  finishes: string[]
  legalities: Record<string, string>
  image_uris?: ImageUris
  type_line?: string
  colors?: string[]
  cmc?: number
  mana_cost?: string
  card_faces?: { image_uris?: ImageUris; colors?: string[]; mana_cost?: string }[]
}

type BulkExport = {
  type: string
  updated_at: string
  jsonl_download_uri: string
}

const bulkUrl = 'https://api.scryfall.com/bulk-data'
const printingFields = [
  'name', 'set_code', 'set_name', 'collector_number', 'language', 'foil', 'nonfoil',
  'legalities', 'image_uris', 'type_line', 'colors', 'mana_value', 'mana_costs',
]
const printingColumns = ['scryfall_id', ...printingFields].join(', ')
let database: ReturnType<typeof openCatalog> | undefined
let view: View = 'catalog'
let filters = defaultFilters
type CachedCatalogSearch = {
  matchCount?: number
  pages: Map<number, Record<string, unknown>[]>
}
const catalogSearches = new Map<string, CachedCatalogSearch>()
const catalogSearchCacheLimit = 4
const catalogPageCacheLimit = 8
let catalogPage = 0
let activePage = 0
const binderPages = new Map<string, number>()
let binderFilters: BinderFilters | null = null
let binderSorting = defaultBinderSorting
let activeBinderId = defaultBinderId
let binderMetadataReady = false
let legalitiesReady = false
let binderSpreadCapacity = binderSpreadSize
let syncing = false
let languages: string[] = []
let nameIndexReady = false
let nameIndexScheduled = false
let nameIndexAttempted = false

async function openCatalog() {
  const sqlite = await sqlite3InitModule()
  // The installed SQLite version supports retrying even though its types omit the option.
  const poolOptions = {
    initialCapacity: 6,
    preserveOnInitFailure: true,
    forceReinitIfPreviouslyFailed: true,
  }
  const { OpfsSAHPoolDb } = await sqlite.installOpfsSAHPoolVfs(poolOptions)
  const collection = new OpfsSAHPoolDb('/collection.sqlite3')
  try {
    // Seed an empty database without recreating a starter binder the user has deleted.
    collection.exec(`
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS saved_binders (
        id TEXT PRIMARY KEY NOT NULL,
        name TEXT NOT NULL
      );
      INSERT INTO saved_binders (id, name)
        SELECT 'main', 'My Binder' WHERE NOT EXISTS (SELECT 1 FROM saved_binders);
      CREATE TABLE IF NOT EXISTS collection_entries (
        id INTEGER PRIMARY KEY,
        scryfall_id TEXT NOT NULL,
        quantity INTEGER NOT NULL CHECK (quantity > 0),
        finish TEXT NOT NULL,
        condition TEXT NOT NULL,
        binder TEXT NOT NULL,
        slot INTEGER CHECK (slot >= 0),
        owned_language TEXT
      );
      CREATE TABLE IF NOT EXISTS binder_page_reserve (
        binder TEXT PRIMARY KEY,
        spreads INTEGER NOT NULL CHECK (spreads > 0)
      );
      CREATE TABLE IF NOT EXISTS collection_tags (
        collection_id INTEGER NOT NULL REFERENCES collection_entries(id) ON DELETE CASCADE,
        tag TEXT NOT NULL COLLATE NOCASE,
        PRIMARY KEY (collection_id, tag)
      );
    `)
    const collectionColumns = collection.selectObjects('PRAGMA table_info(collection_entries)')
    if (!collectionColumns.some((column) => column.name === 'slot')) {
      collection.exec('ALTER TABLE collection_entries ADD COLUMN slot INTEGER CHECK (slot >= 0)')
    }
    if (!collectionColumns.some((column) => column.name === 'owned_language')) {
      collection.exec('ALTER TABLE collection_entries ADD COLUMN owned_language TEXT')
    }
    collection.exec(`
      CREATE UNIQUE INDEX IF NOT EXISTS collection_slot ON collection_entries (binder, slot);
      CREATE INDEX IF NOT EXISTS collection_printing ON collection_entries (scryfall_id);
    `)
  } catch (error) {
    collection.close()
    throw error
  }

  const catalog = new OpfsSAHPoolDb('/catalog.sqlite3')
  try {
    catalog.exec(`
      CREATE TABLE IF NOT EXISTS card_printings (
        id INTEGER PRIMARY KEY,
        scryfall_id TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        set_code TEXT NOT NULL,
        set_name TEXT NOT NULL,
        collector_number TEXT NOT NULL,
        language TEXT NOT NULL,
        foil INTEGER NOT NULL CHECK (foil IN (0, 1)),
        nonfoil INTEGER NOT NULL CHECK (nonfoil IN (0, 1)),
        allowed_formats TEXT CHECK (json_type(allowed_formats) = 'array'),
        legalities TEXT CHECK (json_type(legalities) = 'object'),
        image_uris TEXT CHECK (image_uris IS NULL OR json_valid(image_uris))
      );
      CREATE TABLE IF NOT EXISTS catalog_version (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS card_printings_name_order
        ON card_printings (name COLLATE NOCASE, set_code, collector_number);
    `)
    const columns = catalog.selectObjects('PRAGMA table_info(card_printings)')
    for (const [name, type] of Object.entries({
      type_line: 'TEXT', colors: 'TEXT', mana_value: 'REAL', mana_costs: 'TEXT',
      legalities: "TEXT CHECK (json_type(legalities) = 'object')",
    })) {
      if (!columns.some((column) => column.name === name)) {
        catalog.exec(`ALTER TABLE card_printings ADD COLUMN ${name} ${type}`)
      }
    }
    binderMetadataReady = catalog.selectValue('SELECT updated_at FROM catalog_version WHERE id = 1') != null
      && catalog.selectValue('SELECT 1 FROM card_printings WHERE type_line IS NULL LIMIT 1') == null
    legalitiesReady = catalog.selectValue('SELECT 1 FROM card_printings WHERE legalities IS NULL LIMIT 1') == null
    nameIndexReady = catalog.selectValue("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'card_name_search'") != null
    return { catalog, collection }
  } catch (error) {
    catalog.close()
    collection.close()
    throw error
  }
}

function getDatabase() {
  return database ??= openCatalog().catch((error: unknown) => {
    database = undefined
    if ((error instanceof DOMException || error instanceof Error) && (error.name === 'NoModificationAllowedError' ||
      error.message.toLowerCase() === 'no modification allowed')) {
      throw new Error('The local database is locked. Close other Living Library tabs or windows, then choose Retry Local Database.')
    }
    throw error
  })
}

function scheduleNameIndex(catalog: Database) {
  if (nameIndexReady || nameIndexScheduled || nameIndexAttempted) return
  nameIndexScheduled = true
  // Let the saved catalog render first. If an import is in progress, its
  // completion handler will reschedule the build against the committed data.
  setTimeout(() => {
    nameIndexScheduled = false
    if (syncing) return
    try {
      if (catalog.selectValue('SELECT 1 FROM card_printings LIMIT 1') == null) return
      nameIndexAttempted = true
      catalog.transaction(() => catalog.exec(`
        CREATE VIRTUAL TABLE card_name_search USING fts5(
          name, content='card_printings', content_rowid='id', tokenize='trigram'
        );
        INSERT INTO card_name_search(card_name_search) VALUES ('rebuild');

        CREATE TRIGGER card_name_search_insert AFTER INSERT ON card_printings BEGIN
          INSERT INTO card_name_search(rowid, name) VALUES (new.id, new.name);
        END;
        CREATE TRIGGER card_name_search_delete AFTER DELETE ON card_printings BEGIN
          INSERT INTO card_name_search(card_name_search, rowid, name) VALUES ('delete', old.id, old.name);
        END;
        CREATE TRIGGER card_name_search_update AFTER UPDATE OF name ON card_printings
        WHEN new.name IS NOT old.name BEGIN
          INSERT INTO card_name_search(card_name_search, rowid, name) VALUES ('delete', old.id, old.name);
          INSERT INTO card_name_search(rowid, name) VALUES (new.id, new.name);
        END;
      `))
      nameIndexReady = true
    } catch (error) {
      // The base catalog remains usable if FTS is unavailable or storage is full.
      console.warn('Could not build the catalog name index; using the existing search.', error)
    }
  }, 1500)
}

async function* streamCards(body: ReadableStream<BufferSource>) {
  const reader = body.pipeThrough(new DecompressionStream('gzip'))
    .pipeThrough(new TextDecoderStream('utf-8', { fatal: true }))
    .getReader()
  let remainder = ''
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      const lines = (remainder + value).split('\n')
      remainder = lines.pop() ?? ''
      for (const line of lines) {
        if (line.trim()) yield JSON.parse(line) as ScryfallCard
      }
    }
    if (remainder.trim()) yield JSON.parse(remainder) as ScryfallCard
  } finally {
    void reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}

async function refreshCatalog(catalog: Database, source: BulkExport) {
  const response = await fetch(source.jsonl_download_uri)
  if (!response.ok || !response.body) {
    throw new Error(`Scryfall catalog download failed (HTTP ${response.status}).`)
  }

  try {
    // Track all IDs for removals, but stage full records only when stored fields differ.
    // TEMP tables keep the live catalog unchanged while the network stream is still open.
    catalog.exec(`
      CREATE TEMP TABLE seen_printings (scryfall_id TEXT PRIMARY KEY) WITHOUT ROWID;
      CREATE TEMP TABLE changed_printings AS SELECT ${printingColumns} FROM card_printings WHERE 0;
    `)

    let count = 0
    const markSeen = catalog.prepare('INSERT INTO seen_printings VALUES (?)')
    try {
      const stageChange = catalog.prepare(`
        WITH incoming (${printingColumns}) AS (
          VALUES (${Array(printingFields.length + 1).fill('?').join(', ')})
        )
        INSERT INTO changed_printings (${printingColumns})
        SELECT ${printingColumns} FROM incoming
        WHERE NOT EXISTS (
          SELECT 1 FROM card_printings AS stored WHERE stored.scryfall_id = incoming.scryfall_id
          AND (${printingFields.map((field) => `stored.${field}`).join(', ')})
            IS (${printingFields.map((field) => `incoming.${field}`).join(', ')})
        )
      `)
      try {
      for await (const card of streamCards(response.body)) {
        const images = card.image_uris ?? card.card_faces?.map((face) => face.image_uris ?? null)
        const faceColors = card.card_faces?.filter((face) => face.colors != null)
        const colors = card.colors ?? (faceColors?.length ? [...new Set(faceColors.flatMap((face) => face.colors ?? []))] : null)
        const manaCosts = [card.mana_cost, ...(card.card_faces?.map((face) => face.mana_cost) ?? [])].filter(Boolean)
        markSeen.bind([card.id]).step()
        markSeen.reset()
        stageChange.bind([
          card.id, card.name, card.set, card.set_name, card.collector_number,
          card.lang, Number(card.finishes.includes('foil')),
          Number(card.finishes.includes('nonfoil')), JSON.stringify(card.legalities ?? {}),
          images ? JSON.stringify(images) : null,
          card.type_line ?? '', colors ? JSON.stringify(colors) : null, card.cmc ?? null, JSON.stringify(manaCosts),
        ])
        stageChange.step()
        stageChange.reset()
        count += 1
        if (count % 10_000 === 0) {
          self.postMessage({ type: 'sync', message: `Checking catalog… ${count.toLocaleString()} printings scanned` })
        }
      }
      } finally {
        stageChange.finalize()
      }
    } finally {
      markSeen.finalize()
    }

    if (!count) throw new Error('Scryfall returned an empty catalog.')
    // Publish the catalog changes and version together, or roll both back.
    catalog.transaction(() => {
      catalog.exec(`
        INSERT INTO card_printings (${printingColumns})
        SELECT ${printingColumns} FROM changed_printings WHERE 1
        ON CONFLICT(scryfall_id) DO UPDATE SET
          ${printingFields.map((field) => `${field} = excluded.${field}`).join(', ')};

        DELETE FROM card_printings WHERE NOT EXISTS (
          SELECT 1 FROM seen_printings
          WHERE seen_printings.scryfall_id = card_printings.scryfall_id
        );
      `)
      catalog.exec({
        sql: 'INSERT OR REPLACE INTO catalog_version (id, updated_at) VALUES (1, ?)',
        bind: [source.updated_at],
      })
    })
    binderMetadataReady = true
    legalitiesReady = true
  } finally {
    catalog.exec('DROP TABLE IF EXISTS temp.changed_printings; DROP TABLE IF EXISTS temp.seen_printings;')
  }
}

const cardSummary = 'id, scryfall_id, name, set_code, collector_number, language, image_uris'
const sortOrders = {
  name: 'name COLLATE NOCASE, set_code, collector_number, id',
  'name-desc': 'name COLLATE NOCASE DESC, set_code, collector_number, id',
  set: 'set_name COLLATE NOCASE, set_code, CAST(collector_number AS INTEGER), collector_number, id',
}

// Older catalogs store playable formats as a list rather than statuses by format.
const playableInCondition = `(EXISTS (SELECT 1 FROM json_each(legalities) WHERE key = ? AND value IN ('legal', 'restricted'))
  OR (legalities IS NULL AND EXISTS (SELECT 1 FROM json_each(allowed_formats) WHERE value = ?)))`

function cachedCatalogSearch() {
  const key = JSON.stringify([
    filters.query.trim(), [...filters.languages].sort(), filters.set.trim(),
    filters.legalIn, filters.finish, filters.sort,
  ])
  const cached: CachedCatalogSearch = catalogSearches.get(key) ?? { pages: new Map() }
  catalogSearches.delete(key)
  catalogSearches.set(key, cached)
  if (catalogSearches.size > catalogSearchCacheLimit) {
    const oldest = catalogSearches.keys().next().value
    if (oldest !== undefined) catalogSearches.delete(oldest)
  }
  return cached
}

function catalogResults(catalog: Database, page: number) {
  const cached = cachedCatalogSearch()
  const cachedRows = cached.pages.get(page)
  if (cachedRows && cached.matchCount !== undefined) {
    return { rows: cachedRows, matchCount: cached.matchCount, page }
  }

  const conditions: string[] = []
  const values: (string | number)[] = []
  const query = filters.query.trim()
  if (query) {
    if (/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(query)) {
      conditions.push('scryfall_id = ?')
      values.push(query.toLowerCase())
    } else if (nameIndexReady && [...query].length >= 3 && !query.includes(String.fromCharCode(0))) {
      // FTS narrows the rows; the original test preserves literal substring semantics.
      conditions.push(`id IN (
        SELECT rowid FROM card_name_search WHERE card_name_search MATCH ?
        UNION ALL SELECT id FROM card_printings WHERE scryfall_id = ?
      ) AND (instr(lower(name), lower(?)) > 0 OR scryfall_id = ?)`)
      values.push('"' + query.replaceAll('"', '""') + '"', query.toLowerCase(), query, query.toLowerCase())
    } else {
      conditions.push('(instr(lower(name), lower(?)) > 0 OR lower(scryfall_id) = lower(?))')
      values.push(query, query)
    }
  }
  if (filters.languages.length) {
    conditions.push(`language IN (${filters.languages.map(() => '?').join(', ')})`)
    values.push(...filters.languages)
  }
  if (filters.set.trim()) {
    conditions.push('(lower(set_code) = lower(?) OR instr(lower(set_name), lower(?)) > 0)')
    values.push(filters.set.trim(), filters.set.trim())
  }
  if (filters.legalIn) {
    conditions.push(playableInCondition)
    values.push(filters.legalIn, filters.legalIn)
  }
  if (filters.finish === 'foil' || filters.finish === 'nonfoil') conditions.push(`${filters.finish} = 1`)

  const from = conditions.length ? `FROM card_printings WHERE ${conditions.join(' AND ')}` : 'FROM card_printings'
  const matchCount = cached.matchCount ??= Number(catalog.selectValue(
    `SELECT count(*) ${from}`, values.length ? values : undefined,
  ))
  const lastPage = Math.max(0, Math.ceil(matchCount / binderSpreadSize) - 1)
  const currentPage = Math.min(page, lastPage)
  const rows = catalog.selectObjects(
    `SELECT ${cardSummary} ${from}
     ORDER BY ${sortOrders[filters.sort] ?? sortOrders.name} LIMIT ? OFFSET ?`,
    [...values, binderSpreadSize, currentPage * binderSpreadSize],
  )
  cached.pages.set(currentPage, rows)
  if (cached.pages.size > catalogPageCacheLimit) {
    const oldestPage = cached.pages.keys().next().value
    if (oldestPage !== undefined) cached.pages.delete(oldestPage)
  }
  return { rows, matchCount, page: currentPage }
}

function collectionRows({ catalog, collection }: Awaited<ReturnType<typeof openCatalog>>, offset: number) {
  const conditions = ['binder = ?', 'slot IS NOT NULL']
  const values: (string | number)[] = [activeBinderId]
  if (!binderFilters) {
    conditions.push('slot >= ?', 'slot < ?')
    values.push(offset, offset + binderSpreadCapacity)
  }
  if (binderFilters?.tag) {
    conditions.push('EXISTS (SELECT 1 FROM collection_tags WHERE collection_id = collection_entries.id AND tag = ?)')
    values.push(binderFilters.tag)
  }
  const customSort = binderFilters?.tagOrder === 'priorities'
  const tagOrder = customSort ? '' : binderFilters?.tagOrder
  const firstTag = tagOrder
    ? ', (SELECT min(tag COLLATE NOCASE) FROM collection_tags WHERE collection_id = collection_entries.id) AS first_tag'
    : ''
  const ordering = tagOrder ? `first_tag IS NULL, first_tag COLLATE NOCASE ${tagOrder === 'desc' ? 'DESC' : 'ASC'}, slot` : 'slot'
  const entries = collection.selectObjects(
    `SELECT id, scryfall_id, slot, finish, quantity, owned_language,
            (SELECT json_group_array(tag) FROM collection_tags WHERE collection_id = collection_entries.id) AS tags${firstTag}
     FROM collection_entries WHERE ${conditions.join(' AND ')} ORDER BY ${ordering}`,
    values,
  )
  const metadataFilters = binderFilters && (binderFilters.typeLine || binderFilters.color ||
    binderFilters.manaCost || binderFilters.sets || binderFilters.legalIn)
  const query = binderFilters?.query.toLowerCase()
  const filterByPrinting = metadataFilters || query
  const printings = binderFilters && (filterByPrinting || customSort)
    ? matchingPrintings(catalog, binderFilters, entries.map((entry) => entry.scryfall_id)) : null
  // The saved ID can still match when the printing is missing from the local catalog.
  const matchingEntries = filterByPrinting ? entries.filter((entry) =>
    printings?.has(entry.scryfall_id) || (!metadataFilters && String(entry.scryfall_id).toLowerCase() === query),
  ) : entries
  const visibleEntries = customSort && printings ? sortByBinderPriorities(matchingEntries, printings) : matchingEntries
  const rows = Array.from({ length: binderSpreadCapacity }, (_, index) => {
    const entry = binderFilters ? visibleEntries[offset + index] : entries.find((entry) => entry.slot === offset + index)
    if (!entry) return null
    const card = printings ? printings.get(entry.scryfall_id)
      : catalog.selectObject(`SELECT ${cardSummary} FROM card_printings WHERE scryfall_id = ?`, [entry.scryfall_id])
    return { ...(card ?? {
      id: entry.id, scryfall_id: entry.scryfall_id, name: 'Printing unavailable',
      set_code: '', collector_number: '', language: '', image_uris: null,
    }), language: entry.owned_language ?? card?.language ?? '', ownedFinish: entry.finish, ownedQuantity: entry.quantity,
    collectionId: entry.id, ownedSlot: entry.slot, tags: JSON.parse(String(entry.tags)) }
  })
  return { rows, matchCount: visibleEntries.length }
}

const binderCollator = new Intl.Collator('en', { sensitivity: 'base', numeric: true })
const manaColorOrder = 'WUBRG'

function sortByBinderPriorities<T extends Record<string, unknown>>(
  entries: T[],
  printings: ReadonlyMap<unknown, Record<string, unknown>>,
) {
  const { rules, prioritizedTags } = binderSorting
  const tagRanks = prioritizedTags.split(/\r?\n/).map((tag) => tag.trim().toLowerCase()).filter(Boolean)
  const rankedEntries = entries.map((entry) => {
    const card = printings.get(entry.scryfall_id)
    const tags = (JSON.parse(String(entry.tags)) as string[]).sort(binderCollator.compare)
    const tagRank = tagRanks.findIndex((tag) => tags.some((value) => value.toLowerCase() === tag))
    const colors = card?.colors == null ? null : JSON.parse(String(card.colors)) as string[]
    const values: Record<BinderSortRule['field'], string | number | null> = {
      tag: tagRank < 0 ? tags[0] ?? null : tagRanks[tagRank],
      name: card?.name == null ? null : String(card.name),
      type: card?.type_line ? String(card.type_line) : null,
      color: colors ? [...manaColorOrder].flatMap((color, index) => colors.includes(color) ? [index + 1] : []).join('') : null,
      mana: card?.mana_value == null ? null : Number(card.mana_value),
      set: card?.set_name == null ? null : String(card.set_name),
      slot: Number(entry.slot),
    }
    return { entry, values, tagRank: tagRank < 0 ? Infinity : tagRank }
  })

  return rankedEntries.sort((left, right) => {
    for (const { field, direction } of rules) {
      if (field === 'tag' && left.tagRank !== right.tagRank) return left.tagRank < right.tagRank ? -1 : 1
      const a = left.values[field]
      const b = right.values[field]
      if (a === b) continue
      if (a === null) return 1
      if (b === null) return -1
      const order = typeof a === 'number' && typeof b === 'number'
        ? a - b : binderCollator.compare(String(a), String(b))
      if (order) return direction === 'desc' ? -order : order
    }
    return Number(left.entry.slot) - Number(right.entry.slot)
  }).map(({ entry }) => entry)
}

function matchingPrintings(catalog: Database, filters: BinderFilters, ids: unknown[]) {
  const conditions = ['scryfall_id IN (SELECT value FROM json_each(?))']
  const values: (string | number)[] = [JSON.stringify([...new Set(ids)])]
  if (filters.query) {
    conditions.push('(instr(lower(name), lower(?)) > 0 OR lower(scryfall_id) = lower(?))')
    values.push(filters.query, filters.query)
  }
  if (filters.typeLine) {
    conditions.push('instr(lower(type_line), lower(?)) > 0')
    values.push(filters.typeLine)
  }
  if (filters.legalIn) {
    conditions.push(playableInCondition)
    values.push(filters.legalIn, filters.legalIn)
  }
  if (filters.color === 'colorless') {
    conditions.push('json_array_length(colors) = 0')
  } else if (filters.color) {
    conditions.push('EXISTS (SELECT 1 FROM json_each(colors) WHERE value = ?)')
    values.push(filters.color)
  }
  if (filters.manaCost) {
    if (/^(?:\d+(?:\.\d+)?|\.\d+)$/.test(filters.manaCost)) {
      conditions.push('mana_value = ?')
      values.push(Number(filters.manaCost))
    } else {
      conditions.push("EXISTS (SELECT 1 FROM json_each(mana_costs) WHERE replace(upper(value), ' ', '') = ?)")
      values.push(filters.manaCost.replace(/\s/g, '').toUpperCase())
    }
  }
  const sets = filters.sets.split(',').map((set) => set.trim()).filter(Boolean)
  if (sets.length) {
    conditions.push(`(${sets.map(() => '(lower(set_code) = lower(?) OR instr(lower(set_name), lower(?)) > 0)').join(' OR ')})`)
    values.push(...sets.flatMap((set) => [set, set]))
  }
  const rows = catalog.selectObjects(
    `SELECT ${cardSummary}, type_line, colors, mana_value, set_name FROM card_printings WHERE ${conditions.join(' AND ')}`,
    values,
  )
  return new Map(rows.map((row) => [row.scryfall_id, row]))
}

function availableFinishes(printing: { foil?: unknown; nonfoil?: unknown }): OwnedFinish[] {
  const finishes: OwnedFinish[] = []
  if (printing.nonfoil) finishes.push('nonfoil')
  if (printing.foil) finishes.push('foil')
  return finishes.length ? finishes : ['unspecified']
}

function printingDetails({ catalog, collection }: Awaited<ReturnType<typeof openCatalog>>, id: string): PrintingDetails {
  const printing = catalog.selectObject(
    'SELECT set_name, legalities, allowed_formats, foil, nonfoil FROM card_printings WHERE scryfall_id = ?', [id],
  )
  if (!printing) throw new Error('This printing is no longer in the catalog.')
  const owned = collection.selectObject(
    `SELECT coalesce(sum(quantity), 0) AS total,
            coalesce(sum(quantity) FILTER (WHERE finish = 'foil'), 0) AS foil,
            coalesce(sum(quantity) FILTER (WHERE finish = 'nonfoil'), 0) AS nonfoil,
            coalesce(sum(quantity) FILTER (WHERE finish = 'etched'), 0) AS etched
     FROM collection_entries WHERE scryfall_id = ?`, [id],
  )
  return {
    setName: String(printing.set_name),
    legalities: printing.legalities == null
      ? Object.fromEntries((JSON.parse(String(printing.allowed_formats ?? '[]')) as string[]).map((format) => [format, 'legal']))
      : JSON.parse(String(printing.legalities)),
    legalitiesComplete: printing.legalities != null,
    finishes: availableFinishes(printing),
    owned: Number(owned?.total ?? 0),
    ownedFoil: Number(owned?.foil ?? 0),
    ownedNonfoil: Number(owned?.nonfoil ?? 0),
    ownedEtched: Number(owned?.etched ?? 0),
  }
}

function lastBinderSlot(collection: Database) {
  return Number(collection.selectValue(
    'SELECT max(slot) FROM collection_entries WHERE binder = ?', [activeBinderId],
  ) ?? -1)
}

function reserveNextSpread(collection: Database) {
  const lastSlot = lastBinderSlot(collection)
  if (lastSlot < 0) return

  const spread = Math.floor(lastSlot / binderSpreadCapacity)
  const pageSize = binderSpreadCapacity / 2
  const rightPageStart = spread * binderSpreadCapacity + pageSize
  if (lastSlot < rightPageStart) return

  const occupied = Number(collection.selectValue(
    'SELECT count(*) FROM collection_entries WHERE binder = ? AND slot >= ? AND slot < ?',
    [activeBinderId, rightPageStart, rightPageStart + pageSize],
  ))
  if (occupied < pageSize - 1) return

  const spreads = spread + 2
  const reserved = Number(collection.selectValue('SELECT spreads FROM binder_page_reserve WHERE binder = ?', [activeBinderId]) ?? 1)
  if (reserved >= spreads) return
  collection.exec({
    sql: `INSERT INTO binder_page_reserve (binder, spreads) VALUES (?, ?)
          ON CONFLICT(binder) DO UPDATE SET spreads = max(spreads, excluded.spreads)`,
    bind: [activeBinderId, spreads],
  })
}

// Occupied slots can extend the binder past its saved reserve. Record that size before removing cards.
function preserveBinderSpreads(collection: Database) {
  const spreads = Math.floor(lastBinderSlot(collection) / binderSpreadCapacity) + 1
  if (spreads < 1) return
  collection.exec({
    sql: `INSERT INTO binder_page_reserve (binder, spreads) VALUES (?, ?)
          ON CONFLICT(binder) DO UPDATE SET spreads = max(spreads, excluded.spreads)`,
    bind: [activeBinderId, spreads],
  })
}

function editBinder({ catalog, collection }: Awaited<ReturnType<typeof openCatalog>>,
  request: Extract<CatalogRequest, { type: 'place' | 'move' }>) {
  const { slot } = request
  const offset = activePage * binderSpreadCapacity
  if (view !== 'binder' || binderFilters || !Number.isSafeInteger(slot) || slot < offset || slot >= offset + binderSpreadCapacity) {
    throw new Error('Select a pocket on the current binder spread.')
  }

  collection.transaction(() => {
    const target = collection.selectValue('SELECT id FROM collection_entries WHERE binder = ? AND slot = ?', [activeBinderId, slot])
    if (request.type === 'place') {
      if (target != null) throw new Error('Choose an empty pocket for this card.')
      const printing = catalog.selectObject('SELECT foil, nonfoil FROM card_printings WHERE scryfall_id = ?', [request.scryfallId])
      if (!printing) throw new Error('This printing is no longer in the catalog.')
      if (!availableFinishes(printing).includes(request.finish)) throw new Error('Choose an available finish for this printing.')
      collection.exec({
        sql: `INSERT INTO collection_entries (scryfall_id, quantity, finish, condition, binder, slot)
              VALUES (?, 1, ?, 'unspecified', ?, ?)`,
        bind: [request.scryfallId, request.finish, activeBinderId, slot],
      })
      reserveNextSpread(collection)
      return
    }

    const source = collection.selectValue('SELECT id FROM collection_entries WHERE binder = ? AND slot = ?', [activeBinderId, request.from])
    if (source == null) throw new Error('The selected card is no longer in that pocket.')
    if (source === target) return
    const sql = 'UPDATE collection_entries SET slot = ? WHERE id = ?'
    if (target != null) collection.exec({ sql, bind: [null, target] })
    collection.exec({ sql, bind: [slot, source] })
    if (target != null) collection.exec({ sql, bind: [request.from, target] })
    reserveNextSpread(collection)
  })
}

function updateSelectedCards(collection: Database, request: Extract<CatalogRequest, { type: 'remove' | 'tag' }>) {
  if (view !== 'binder' || !request.targets.length) throw new Error('Select cards in the binder first.')
  const tag = request.type === 'tag' ? request.tag.trim() : ''
  if (request.type === 'tag' && (!tag || tag.length > 40)) {
    throw new Error('Enter a tag between 1 and 40 characters.')
  }

  collection.transaction(() => {
    if (request.type === 'remove') preserveBinderSpreads(collection)
    for (const { slot, collectionId } of request.targets) {
      const bind = [collectionId, activeBinderId, slot]
      // A stale target aborts the whole batch, including changes to earlier cards in the loop.
      const matches = collection.selectValue(
        'SELECT id FROM collection_entries WHERE id = ? AND binder = ? AND slot = ?', bind,
      )
      if (matches == null) throw new Error('A selected card is no longer in its pocket. Cancel and select the cards again.')
      if (request.type === 'remove') {
        collection.exec({ sql: 'DELETE FROM collection_entries WHERE id = ? AND binder = ? AND slot = ?', bind })
      } else {
        collection.exec({
          sql: 'INSERT INTO collection_tags (collection_id, tag) VALUES (?, ?) ON CONFLICT DO NOTHING',
          bind: [collectionId, tag],
        })
      }
    }
  })
}

function removeBinderCards(collection: Database, request: Extract<CatalogRequest, BinderRemoval>) {
  const { binderId } = request
  // The confirmation names a specific binder. Recheck it before making any changes.
  if (binderId !== activeBinderId) throw new Error('The active binder has changed. Try again from My Binders.')

  const nextBinderId = collection.transaction(() => {
    if (request.type === 'clear-binder') preserveBinderSpreads(collection)
    // Delete even unplaced and filtered-out copies. SQLite cascades the deletion to their tags.
    collection.exec({ sql: 'DELETE FROM collection_entries WHERE binder = ?', bind: [binderId] })
    if (request.type === 'clear-binder') return binderId

    collection.exec({ sql: 'DELETE FROM binder_page_reserve WHERE binder = ?', bind: [binderId] })
    collection.exec({ sql: 'DELETE FROM saved_binders WHERE id = ?', bind: [binderId] })
    if (request.nextBinder) {
      const next = collection.selectValue('SELECT id FROM saved_binders WHERE id = ?', [request.nextBinder.id])
      if (typeof next !== 'string') throw new Error('The next binder could not be found. Try again from My Binders.')
      return next
    }

    // Replace the last binder in the same transaction. A new ID gives it fresh preferences.
    const id = crypto.randomUUID()
    collection.exec({ sql: 'INSERT INTO saved_binders (id, name) VALUES (?, ?)', bind: [id, 'My Binder'] })
    return id
  })

  // Reset the affected binder's view after commit. Other binders keep their remembered pages.
  binderPages.delete(binderId)
  binderFilters = null
  if (request.type === 'delete-binder') {
    activeBinderId = nextBinderId
    binderSpreadCapacity = request.nextBinder ? request.nextBinder.pageSize * 2 : binderSpreadSize
    binderSorting = request.nextBinder?.binderSorting ?? defaultBinderSorting
  }
  if (view === 'binder') activePage = binderPages.get(activeBinderId) ?? 0
}

function exportBinder(collection: Database, request: Extract<CatalogRequest, { type: 'export-binder' }>): BinderFile {
  const { binderId, preferences } = request
  const name = collection.selectValue('SELECT name FROM saved_binders WHERE id = ?', [binderId])
  if (typeof name !== 'string') throw new Error('This binder could not be found.')
  const cards: BinderFileCard[] = collection.selectObjects(
    `SELECT scryfall_id, slot, quantity, finish, condition, owned_language,
            (SELECT json_group_array(tag) FROM collection_tags WHERE collection_id = collection_entries.id) AS tags
     FROM collection_entries WHERE binder = ? ORDER BY slot, id`, [binderId],
  ).map((row) => ({
    scryfallId: String(row.scryfall_id), slot: row.slot == null ? null : Number(row.slot), quantity: Number(row.quantity),
    finish: row.finish as OwnedFinish, condition: String(row.condition), tags: JSON.parse(String(row.tags)),
    ...(typeof row.owned_language === 'string' ? { language: row.owned_language } : {}),
  }))
  const reservedSpreads = Number(collection.selectValue(
    'SELECT spreads FROM binder_page_reserve WHERE binder = ?', [binderId],
  ) ?? 1)
  return { version: 1, name, reservedSpreads, preferences, cards }
}

function importBinder(collection: Database, binderId: string, file: BinderFile) {
  collection.transaction(() => {
    collection.exec({ sql: 'INSERT INTO saved_binders (id, name) VALUES (?, ?)', bind: [binderId, file.name] })
    collection.exec({
      sql: 'INSERT INTO binder_page_reserve (binder, spreads) VALUES (?, ?)',
      bind: [binderId, file.reservedSpreads],
    })
    for (const card of file.cards) {
      const id = collection.selectValue(
        `INSERT INTO collection_entries (scryfall_id, slot, quantity, finish, condition, binder, owned_language)
         VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id`,
        [card.scryfallId, card.slot, card.quantity, card.finish, card.condition, binderId, card.language ?? null],
      )
      for (const tag of card.tags) {
        collection.exec({
          sql: 'INSERT INTO collection_tags (collection_id, tag) VALUES (?, ?) ON CONFLICT DO NOTHING',
          bind: [Number(id), tag],
        })
      }
    }
  })
}

function publishResults(db: Awaited<ReturnType<typeof openCatalog>>, edited = false, binderRemoval?: BinderRemoval) {
  const capacity = view === 'binder' ? binderSpreadCapacity : binderSpreadSize
  const offset = activePage * capacity
  let matchCount: number | null = null
  let rows
  if (view === 'catalog') {
    const result = catalogResults(db.catalog, activePage)
    rows = result.rows
    matchCount = result.matchCount
    activePage = result.page
    catalogPage = result.page
  } else {
    let result = collectionRows(db, offset)
    if (binderFilters) {
      matchCount = result.matchCount
      const lastPage = Math.max(0, Math.ceil(matchCount / capacity) - 1)
      if (activePage > lastPage) {
        activePage = lastPage
        result = collectionRows(db, activePage * capacity)
      }
    } else {
      binderPages.set(activeBinderId, activePage)
    }
    rows = result.rows
  }
  const lastSlot = lastBinderSlot(db.collection)
  const reservedSpreads = Number(db.collection.selectValue(
    'SELECT spreads FROM binder_page_reserve WHERE binder = ?', [activeBinderId],
  ) ?? 1)
  self.postMessage({
    type: 'results', binderRemoval,
    view, languages, edited, lastSlot, reservedSpreads,
    // A binder can contain imported cards without assigned slots even when every pocket is empty.
    hasBinderCards: lastSlot >= 0 || db.collection.selectValue(
      'SELECT 1 FROM collection_entries WHERE binder = ? LIMIT 1', [activeBinderId],
    ) != null,
    activeBinderId,
    binders: db.collection.selectObjects('SELECT id, name FROM saved_binders ORDER BY rowid'),
    rows: rows.slice(0, capacity),
    page: activePage,
    matchCount, binderMetadataReady,
    binderTags: view === 'binder' ? db.collection.selectObjects(
      `SELECT min(tag COLLATE BINARY) AS tag FROM collection_tags
       JOIN collection_entries ON collection_entries.id = collection_id
       WHERE binder = ? AND slot IS NOT NULL GROUP BY collection_tags.tag COLLATE NOCASE
       ORDER BY min(tag COLLATE BINARY) COLLATE NOCASE`, [activeBinderId],
    ).map((row) => String(row.tag)) : [],
    updatedAt: db.catalog.selectValue('SELECT updated_at FROM catalog_version WHERE id = 1') ?? null,
  })
}

function refreshLanguages(catalog: Database) {
  languages = catalog.selectObjects('SELECT DISTINCT language FROM card_printings ORDER BY language')
    .map((row) => String(row.language))
}

async function syncCatalog(db: Awaited<ReturnType<typeof openCatalog>>) {
  if (syncing) return
  const { catalog } = db
  syncing = true
  self.postMessage({ type: 'sync', message: 'Checking Scryfall for catalog updates…' })
  try {
    const response = await fetch(bulkUrl, {
      headers: { Accept: 'application/json' },
      cache: 'no-cache',
      signal: AbortSignal.timeout(30_000),
    })
    if (!response.ok) throw new Error(`Scryfall returned HTTP ${response.status}.`)
    const manifest: { data: BulkExport[] } = await response.json()
    const source = manifest.data.find((entry) => entry.type === 'all_cards')
    if (!source?.jsonl_download_uri || !Number.isFinite(Date.parse(source.updated_at))) {
      throw new Error('Scryfall did not provide a usable All Cards export.')
    }

    const localVersion = catalog.selectValue('SELECT updated_at FROM catalog_version WHERE id = 1')
    if (!binderMetadataReady || !legalitiesReady || typeof localVersion !== 'string' || Date.parse(localVersion) < Date.parse(source.updated_at)) {
      self.postMessage({ type: 'sync', message: 'Downloading the Scryfall snapshot to check for card changes…' })
      await refreshCatalog(catalog, source)
      catalogSearches.clear()
      refreshLanguages(catalog)
      publishResults(db)
    }
    self.postMessage({ type: 'sync', message: '' })
  } finally {
    syncing = false
    scheduleNameIndex(catalog)
  }
}

self.onmessage = async ({ data }: MessageEvent<CatalogRequest>) => {
  try {
    const db = await getDatabase()
    if (data.type === 'sync') {
      await syncCatalog(db)
      return
    }
    if (data.type === 'details') {
      self.postMessage({ type: 'details', scryfallId: data.scryfallId, details: printingDetails(db, data.scryfallId) })
      return
    }
    if (data.type === 'export-binder') {
      self.postMessage({ type: 'binder-export', format: data.format, file: exportBinder(db.collection, data) })
      return
    }
    if (data.type === 'import-binder') {
      importBinder(db.collection, data.binderId, data.file)
      activeBinderId = data.binderId
      const { rows, columns, binderSorting: sorting } = data.file.preferences
      binderSpreadCapacity = rows * columns * 2
      binderSorting = sorting
      binderFilters = null
      view = 'binder'
      activePage = 0
      publishResults(db, true)
      return
    }
    if (data.type === 'filter-binder') {
      if (view !== 'binder') throw new Error('Open the binder before applying filters.')
      binderFilters = Object.values(data.filters).some(Boolean) ? data.filters : null
      activePage = binderFilters ? 0 : binderPages.get(activeBinderId) ?? 0
      publishResults(db)
      return
    }
    if (data.type === 'remove' || data.type === 'tag') {
      updateSelectedCards(db.collection, data)
      publishResults(db, true)
      return
    }
    if (data.type === 'clear-binder' || data.type === 'delete-binder') {
      removeBinderCards(db.collection, data)
      publishResults(db, true, { type: data.type, binderId: data.binderId })
      return
    }
    if (data.type === 'place' || data.type === 'move') {
      editBinder(db, data)
      publishResults(db, true)
      return
    }
    if (data.type === 'create-binder' || data.type === 'rename-binder') {
      const name = data.name.trim()
      if (!name || name.length > 60) throw new Error('Enter a binder name between 1 and 60 characters.')
      if (data.type === 'rename-binder') {
        db.collection.exec({ sql: 'UPDATE saved_binders SET name = ? WHERE id = ?', bind: [name, activeBinderId] })
        publishResults(db)
        return
      }
      const id = crypto.randomUUID()
      db.collection.exec({ sql: 'INSERT INTO saved_binders (id, name) VALUES (?, ?)', bind: [id, name] })
      activeBinderId = id
    }
    let fallbackBinder = false
    if (data.type === 'switch-binder' || data.type === 'load') {
      const id = data.binderId ?? defaultBinderId
      if (db.collection.selectValue('SELECT id FROM saved_binders WHERE id = ?', [id]) == null) {
        if (data.type === 'switch-binder') throw new Error('This binder could not be found.')
        activeBinderId = String(db.collection.selectValue('SELECT id FROM saved_binders ORDER BY rowid LIMIT 1'))
        fallbackBinder = true
      } else {
        activeBinderId = id
      }
    }
    if (data.type === 'create-binder' || data.type === 'switch-binder') {
      view = 'binder'
      binderFilters = null
      activePage = binderPages.get(activeBinderId) ?? 0
      binderSpreadCapacity = data.pageSize * 2
      binderSorting = data.binderSorting
      reserveNextSpread(db.collection)
      publishResults(db)
      return
    }
    if (data.type === 'load') {
      refreshLanguages(db.catalog)
      scheduleNameIndex(db.catalog)
    }
    if (data.type === 'layout' || data.type === 'load') {
      binderSorting = data.binderSorting ?? defaultBinderSorting
      if (data.type === 'layout' && data.pageSize === undefined) {
        publishResults(db)
        return
      }
      const size = data.pageSize ?? 0
      if (Number.isInteger(size) && size >= 4 && size <= 16) binderSpreadCapacity = size * 2
      // On a fallback, wait for the renderer to send this binder's layout before reserving pages.
      if (!fallbackBinder) reserveNextSpread(db.collection)
      binderPages.delete(activeBinderId)
    }
    if (data.type === 'view') {
      view = data.view
      binderFilters = null
      activePage = view === 'catalog' ? catalogPage : binderPages.get(activeBinderId) ?? 0
      publishResults(db)
      return
    }
    if (data.type === 'search') {
      filters = data.filters
    }
    if (data.type === 'page') activePage = data.page
    else if (data.type !== 'layout' || view === 'binder') activePage = 0
    publishResults(db)
  } catch (error) {
    self.postMessage({
      type: 'error',
      operation: data.type,
      scryfallId: data.type === 'details' ? data.scryfallId : undefined,
      message: error instanceof Error ? error.message : String(error),
    })
  }
}
