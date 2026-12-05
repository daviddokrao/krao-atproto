import { sql } from 'kysely'
import type { DatetimeString } from '@atproto/syntax'
import type { Database, TagCategoryTable } from '../db.js'

/** Reads and writes of the tag_category table (see tag-worker.ts, tag-routes.ts) */

export async function getTagCategory(
  db: Database,
  tag: string,
): Promise<TagCategoryTable | undefined> {
  return db
    .selectFrom('tag_category')
    .selectAll()
    .where('tag', '=', tag)
    .executeTakeFirst()
}

/** The AI's category; an admin category stays as it is */
export async function setAiCategory(
  db: Database,
  row: {
    tag: string
    category: string
    confidence: number
    model: string
    now?: number
  },
): Promise<void> {
  const values = {
    tag: row.tag,
    category: row.category,
    confidence: row.confidence,
    source: 'ai' as const,
    model: row.model,
    classifiedAt: new Date(row.now ?? Date.now()).toISOString(),
  }
  await db
    .insertInto('tag_category')
    .values(values)
    .onConflict((oc) =>
      oc
        .column('tag')
        .doUpdateSet({
          category: values.category,
          confidence: values.confidence,
          source: values.source,
          model: values.model,
          classifiedAt: values.classifiedAt,
        })
        // An admin wins, also over an answer that was on its way
        .where('tag_category.source', '!=', 'admin'),
    )
    .execute()
}

/** An admin's category, which the AI never changes */
export async function setAdminCategory(
  db: Database,
  tag: string,
  category: string,
  now = Date.now(),
): Promise<TagCategoryTable> {
  const row: TagCategoryTable = {
    tag,
    category,
    confidence: 1,
    source: 'admin',
    model: null,
    classifiedAt: new Date(now).toISOString(),
  }
  await db
    .insertInto('tag_category')
    .values(row)
    .onConflict((oc) =>
      oc.column('tag').doUpdateSet({
        category: row.category,
        confidence: row.confidence,
        source: row.source,
        model: row.model,
        classifiedAt: row.classifiedAt,
      }),
    )
    .execute()
  return row
}

/** Forgets a hashtag's category (the AI classifies it again when it trends) */
export async function clearTagCategory(
  db: Database,
  tag: string,
): Promise<boolean> {
  const result = await db
    .deleteFrom('tag_category')
    .where('tag', '=', tag)
    .executeTakeFirst()
  return Number(result.numDeletedRows) > 0
}

export function tagCategoryView(row: TagCategoryTable) {
  return {
    tag: row.tag,
    category: row.category,
    confidence: Math.round(Math.min(1, Math.max(0, row.confidence)) * 100),
    source: row.source,
    ...(row.model ? { model: row.model } : {}),
    classifiedAt: row.classifiedAt as DatetimeString,
  }
}

export class MalformedCursorError extends Error {}

const encodeCursor = (parts: [string, string]) =>
  Buffer.from(JSON.stringify(parts)).toString('base64url')

function decodeCursor(cursor: string): [string, string] {
  try {
    const parts: unknown = JSON.parse(
      Buffer.from(cursor, 'base64url').toString('utf8'),
    )
    if (
      Array.isArray(parts) &&
      parts.length === 2 &&
      parts.every((p) => typeof p === 'string')
    ) {
      return parts as [string, string]
    }
  } catch {
    // falls through
  }
  throw new MalformedCursorError('Malformed cursor')
}

/** Categorized hashtags, newest classification first */
export async function listTagCategories(
  db: Database,
  opts: {
    category?: string
    source?: string
    query?: string
    limit: number
    cursor?: string
  },
): Promise<{ rows: TagCategoryTable[]; cursor?: string }> {
  let qb = db
    .selectFrom('tag_category')
    .selectAll()
    .orderBy('classifiedAt', 'desc')
    .orderBy('tag', 'asc')
    .limit(opts.limit + 1)
  if (opts.category) qb = qb.where('category', '=', opts.category)
  if (opts.source) qb = qb.where('source', '=', opts.source as 'ai' | 'admin')
  if (opts.query) {
    const like = `%${opts.query.toLowerCase().replace(/[\\%_]/g, '\\$&')}%`
    qb = qb.where(sql<boolean>`tag like ${like} escape '\\'`)
  }
  if (opts.cursor) {
    const [at, tag] = decodeCursor(opts.cursor)
    qb = qb.where((eb) =>
      eb.or([
        eb('classifiedAt', '<', at),
        eb.and([eb('classifiedAt', '=', at), eb('tag', '>', tag)]),
      ]),
    )
  }
  const rows = await qb.execute()
  const page = rows.slice(0, opts.limit)
  const last = page[page.length - 1]
  return {
    rows: page,
    cursor:
      rows.length > opts.limit && last
        ? encodeCursor([last.classifiedAt, last.tag])
        : undefined,
  }
}
