import { sql } from 'kysely'
import { SPAM_CATEGORY } from './ai/tag-categories.js'
import { MalformedCursorError } from './ai/tag-store.js'
import {
  type Database,
  type FeedFollowTable,
  type FeedTagTable,
  visibleDid,
} from './db.js'

export const FOLLOW_COLLECTION = 'app.bsky.graph.follow'
export const STARTER_PACK_COLLECTION = 'app.bsky.graph.starterpack'

/** Most hashtags of one post that count towards trending */
const MAX_TAGS_PER_POST = 10

/** How far back trending hashtags look */
const TRENDING_WINDOW_MS = 7 * 24 * 60 * 60 * 1000

/*
 * Discovery for Krao's own network. The AppView asks "suggestion" and
 * "topics" services for skeletons (lists of DIDs, feeds, topics) and hydrates
 * them itself; Bluesky runs those services, Krao answers from the follows and
 * hashtags of Krao accounts that the indexer sees on the firehose.
 */

/** A follow by a Krao account, or null when the record names no account */
export function feedFollowRowFromRecord(
  uri: string,
  did: string,
  record: unknown,
): FeedFollowTable | null {
  const subject = (record as { subject?: unknown } | null)?.subject
  if (typeof subject !== 'string' || !subject.startsWith('did:')) return null
  return { uri, did, subject, indexedAt: new Date().toISOString() }
}

export async function upsertFeedFollow(db: Database, row: FeedFollowTable) {
  await db
    .insertInto('feed_follow')
    .values(row)
    .onConflict((oc) => oc.column('uri').doNothing())
    .execute()
}

export async function deleteFeedFollow(db: Database, uri: string) {
  await db.deleteFrom('feed_follow').where('uri', '=', uri).execute()
}

/**
 * Hashtags of a post: tag facets in the text plus the record's `tags`,
 * lowercased and without the leading #.
 */
export function postTags(record: unknown): string[] {
  const value = (record ?? {}) as {
    facets?: { features?: { $type?: string; tag?: unknown }[] }[]
    tags?: unknown[]
  }
  const tags = new Set<string>()
  for (const facet of value.facets ?? []) {
    for (const feature of facet.features ?? []) {
      if (
        feature.$type === 'app.bsky.richtext.facet#tag' &&
        typeof feature.tag === 'string'
      ) {
        tags.add(feature.tag)
      }
    }
  }
  for (const tag of value.tags ?? []) {
    if (typeof tag === 'string') tags.add(tag)
  }
  // Normalize before deduplicating: #DeFi and defi are the same tag
  const normalized = [...tags]
    .map((tag) => tag.replace(/^#/, '').trim().toLowerCase())
    .filter((tag) => tag.length > 0 && tag.length <= 64)
  // A post can carry thousands of tag facets; trending only needs a few
  return [...new Set(normalized)].slice(0, MAX_TAGS_PER_POST)
}

export async function setPostTags(
  db: Database,
  uri: string,
  did: string,
  tags: string[],
) {
  await db.deleteFrom('feed_tag').where('uri', '=', uri).execute()
  if (!tags.length) return
  const indexedAt = new Date().toISOString()
  const rows: FeedTagTable[] = tags.map((tag) => ({ uri, did, tag, indexedAt }))
  await db.insertInto('feed_tag').values(rows).execute()
}

export async function deletePostTags(db: Database, uri: string) {
  await db.deleteFrom('feed_tag').where('uri', '=', uri).execute()
}

export async function upsertStarterPack(
  db: Database,
  uri: string,
  did: string,
) {
  await db
    .insertInto('feed_starter_pack')
    .values({ uri, did, indexedAt: new Date().toISOString() })
    .onConflict((oc) => oc.column('uri').doNothing())
    .execute()
}

export async function deleteStarterPack(db: Database, uri: string) {
  await db.deleteFrom('feed_starter_pack').where('uri', '=', uri).execute()
}

/**
 * Starter packs to suggest, newest first, leaving out the viewer's own and
 * those of accounts they already follow (they joined through those already
 * or don't need them).
 */
export async function suggestedStarterPacks(
  db: Database,
  opts: { viewer?: string; limit: number },
): Promise<string[]> {
  let qb = db
    .selectFrom('feed_starter_pack')
    .select('uri')
    .where(visibleDid('did'))
    .orderBy('indexedAt', 'desc')
    .limit(opts.limit)
  if (opts.viewer) {
    const viewer = opts.viewer
    qb = qb
      .where('did', '!=', viewer)
      .where('did', 'not in', (eb) =>
        eb
          .selectFrom('feed_follow')
          .select('subject')
          .where('feed_follow.did', '=', viewer),
      )
  }
  return (await qb.execute()).map((r) => r.uri)
}

export async function deleteDiscoveryDataForDid(db: Database, did: string) {
  await db.deleteFrom('feed_starter_pack').where('did', '=', did).execute()
  await db.deleteFrom('feed_follow').where('did', '=', did).execute()
  await db.deleteFrom('feed_follow').where('subject', '=', did).execute()
  await db.deleteFrom('feed_tag').where('did', '=', did).execute()
}

/**
 * Krao accounts worth following, best first: those followed by the people
 * `relativeTo` follows, then the most followed and most active. Leaves out the
 * viewer and accounts they already follow.
 */
export async function suggestedAccounts(
  db: Database,
  opts: {
    viewer?: string
    relativeTo?: string
    limit: number
    /** Never suggested, eg service or moderator accounts */
    exclude?: Iterable<string>
  },
  /** From accountScores, eg cached; computed when not given */
  scores?: AccountScores,
): Promise<string[]> {
  const { viewer, relativeTo, limit } = opts
  const exclude = new Set<string>(opts.exclude ?? [])
  if (viewer) {
    exclude.add(viewer)
    const follows = await db
      .selectFrom('feed_follow')
      .select('subject')
      .where('did', '=', viewer)
      .execute()
    for (const f of follows) exclude.add(f.subject)
  }
  if (relativeTo) exclude.add(relativeTo)
  for (const { did } of await db
    .selectFrom('hidden_actor')
    .select('did')
    .execute()) {
    exclude.add(did)
  }

  const base = scores ?? (await accountScores(db))
  const score = new Map(base.score)
  const bump = (did: string, points: number) =>
    score.set(did, (score.get(did) ?? 0) + points)

  if (relativeTo) {
    // Followed by the accounts relativeTo follows ("friends of friends")
    const fof = await db
      .selectFrom('feed_follow as a')
      .innerJoin('feed_follow as b', 'b.did', 'a.subject')
      .select(['b.subject', (eb) => eb.fn.countAll<number>().as('count')])
      .where('a.did', '=', relativeTo)
      .groupBy('b.subject')
      .execute()
    for (const row of fof) {
      if (base.known.has(row.subject)) {
        bump(row.subject, 100 * Number(row.count))
      }
    }
  }

  return [...score.entries()]
    .filter(([did]) => base.posters.has(did) && !exclude.has(did))
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, limit)
    .map(([did]) => did)
}

export type AccountScores = {
  /** Every account the indexer knows as a Krao poster or follower */
  known: Set<string>
  /**
   * Accounts that have posted: the only ones suggested, so accounts that just
   * follow (moderators, service accounts) never show up
   */
  posters: Set<string>
  /** Followers and recent activity, the same for every viewer */
  score: Map<string, number>
}

/** The viewer-independent part of suggestedAccounts, which scans the tables */
export async function accountScores(db: Database): Promise<AccountScores> {
  const score = new Map<string, number>()
  const bump = (did: string, points: number) =>
    score.set(did, (score.get(did) ?? 0) + points)

  // Posters are the only accounts suggested; known adds those who follow
  const posters = new Set(
    (await db.selectFrom('feed_post').select('did').distinct().execute()).map(
      (p) => p.did,
    ),
  )
  const knownDids = new Set(posters)
  for (const { did } of await db
    .selectFrom('feed_follow')
    .select('did')
    .distinct()
    .execute()) {
    knownDids.add(did)
  }
  for (const did of knownDids) bump(did, 0)

  const followers = await db
    .selectFrom('feed_follow')
    .select(['subject', (eb) => eb.fn.countAll<number>().as('count')])
    .groupBy('subject')
    .execute()
  for (const row of followers) {
    if (knownDids.has(row.subject)) bump(row.subject, Number(row.count))
  }

  const posts = await db
    .selectFrom('feed_post')
    .select(['did', (eb) => eb.fn.countAll<number>().as('count')])
    .where(
      'indexedAt',
      '>=',
      new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString(),
    )
    .groupBy('did')
    .execute()
  for (const row of posts) bump(row.did, Math.min(Number(row.count), 20) / 10)
  return { known: knownDids, posters, score }
}

export type TrendingTag = {
  tag: string
  postCount: number
  startedAt: string
  dids: string[]
  /** The hashtag's category (M36); unset when it has none yet */
  category?: string
}

/**
 * Hashtags used in the most posts this week, most used first. Spam hashtags
 * (M36) are left out.
 */
export async function trendingTags(
  db: Database,
  limit: number,
  now = Date.now(),
): Promise<TrendingTag[]> {
  const since = new Date(now - TRENDING_WINDOW_MS).toISOString()
  const rows = await db
    .selectFrom('feed_tag')
    .select([
      'tag',
      sql<number>`count(distinct uri)`.as('postCount'),
      sql<string>`min(indexedAt)`.as('startedAt'),
      sql<string>`max(indexedAt)`.as('lastAt'),
      sql<string>`group_concat(distinct did)`.as('dids'),
    ])
    .where('indexedAt', '>=', since)
    .where(visibleDid('did'))
    // Krao safety: posts linking to phishing or drainer sites do not count
    .where('uri', 'not in', (eb) => eb.selectFrom('unsafe_post').select('uri'))
    // M36: hashtags the AI or an admin called spam
    .where('tag', 'not in', (eb) =>
      eb
        .selectFrom('tag_category')
        .select('tag')
        .where('category', '=', SPAM_CATEGORY),
    )
    .groupBy('tag')
    .orderBy('postCount', 'desc')
    .orderBy('lastAt', 'desc')
    .limit(limit)
    .execute()
  const categories = rows.length
    ? await db
        .selectFrom('tag_category')
        .select(['tag', 'category'])
        .where(
          'tag',
          'in',
          rows.map((row) => row.tag),
        )
        .execute()
    : []
  const categoryOf = new Map(categories.map((c) => [c.tag, c.category]))
  return rows.map((row) => ({
    tag: row.tag,
    postCount: Number(row.postCount),
    startedAt: row.startedAt,
    dids: row.dids ? row.dids.split(',').slice(0, 5) : [],
    ...(categoryOf.has(row.tag) ? { category: categoryOf.get(row.tag) } : {}),
  }))
}

export type CategoryTag = { tag: string; postCount: number }

/**
 * Hashtags of a category used this week, most used first (then by name).
 * Spam hashtags are never listed. The cursor is the last hashtag's count and
 * name: counts move between pages, a hashtag can be skipped or repeated.
 */
export async function tagsByCategory(
  db: Database,
  category: string,
  opts: { limit: number; cursor?: string; now?: number },
): Promise<{ tags: CategoryTag[]; cursor?: string }> {
  if (category === SPAM_CATEGORY) return { tags: [] }
  const since = new Date(
    (opts.now ?? Date.now()) - TRENDING_WINDOW_MS,
  ).toISOString()
  const count = sql<number>`count(distinct feed_tag.uri)`
  let qb = db
    .selectFrom('feed_tag')
    .innerJoin('tag_category', 'tag_category.tag', 'feed_tag.tag')
    .select(['feed_tag.tag as tag', count.as('postCount')])
    .where('tag_category.category', '=', category)
    .where('feed_tag.indexedAt', '>=', since)
    .where(visibleDid('feed_tag.did'))
    .where('feed_tag.uri', 'not in', (eb) =>
      eb.selectFrom('unsafe_post').select('uri'),
    )
    .groupBy('feed_tag.tag')
    .orderBy('postCount', 'desc')
    .orderBy('feed_tag.tag', 'asc')
    .limit(opts.limit + 1)
  if (opts.cursor) {
    const at = opts.cursor.indexOf(':')
    const lastCount = Number(opts.cursor.slice(0, at))
    if (at < 1 || !Number.isInteger(lastCount)) {
      throw new MalformedCursorError('Malformed cursor')
    }
    const lastTag = opts.cursor.slice(at + 1)
    qb = qb.having(
      sql<boolean>`${count} < ${lastCount} or (${count} = ${lastCount} and feed_tag.tag > ${lastTag})`,
    )
  }
  const rows = await qb.execute()
  const page = rows.slice(0, opts.limit).map((row) => ({
    tag: row.tag,
    postCount: Number(row.postCount),
  }))
  const last = page[page.length - 1]
  return {
    tags: page,
    cursor:
      rows.length > opts.limit && last
        ? `${last.postCount}:${last.tag}`
        : undefined,
  }
}
