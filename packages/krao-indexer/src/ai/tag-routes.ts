import type { IdResolver } from '@atproto/identity'
import { InvalidRequestError, type Server } from '@atproto/xrpc-server'
import type { AdminAuditLog, RoleCheck } from '../admin-roles.js'
import type { Database } from '../db.js'
import { tagsByCategory } from '../discovery.js'
import { moderatorAuth } from '../gate-moderation.js'
import { net } from '../lexicons/index.js'
import {
  SPAM_CATEGORY,
  TAG_CATEGORIES,
  isCategoryId,
  normalizeTag,
} from './tag-categories.js'
import {
  MalformedCursorError,
  clearTagCategory,
  getTagCategory,
  listTagCategories,
  setAdminCategory,
  tagCategoryView,
} from './tag-store.js'

/*
 * M36 routes: net.krao.discovery.getTagCategories / getTagsByCategory
 * (public) and net.krao.safety.admin.setTagCategory / listTagCategories
 * (safety admins, logged in the shared admin log).
 */
export function addTagCategoryRoutes(
  server: Server,
  db: Database,
  opts: {
    idResolver: IdResolver
    gateDid: string
    admins: RoleCheck
    audit?: AdminAuditLog
  },
) {
  const { discovery, safety } = net.krao
  const adminAuth = (lxm: string) =>
    moderatorAuth(
      {
        idResolver: opts.idResolver,
        gateDid: opts.gateDid,
        moderators: opts.admins,
      },
      lxm,
    )
  const did = (auth: { credentials: unknown }) =>
    (auth.credentials as { did: string }).did

  server.add(discovery.getTagCategories, () => ({
    encoding: 'application/json' as const,
    body: {
      categories: TAG_CATEGORIES.map((c) => ({
        id: c.id,
        vi: c.vi,
        en: c.en,
        listable: c.id !== SPAM_CATEGORY,
      })),
    },
  }))

  server.add(discovery.getTagsByCategory, async ({ params }) => {
    if (!isCategoryId(params.category)) {
      throw new InvalidRequestError('Unknown category', 'UnknownCategory')
    }
    const page = await tagsByCategory(db, params.category, {
      limit: params.limit ?? 25,
      cursor: params.cursor,
    }).catch((err: unknown) => {
      if (err instanceof MalformedCursorError) {
        throw new InvalidRequestError('Malformed cursor')
      }
      throw err
    })
    return {
      encoding: 'application/json' as const,
      body: {
        tags: page.tags.map((t) => ({ ...t, category: params.category })),
        cursor: page.cursor,
      },
    }
  })

  server.add(safety.admin.setTagCategory, {
    auth: adminAuth(safety.admin.setTagCategory.$lxm),
    handler: async ({ auth, input }) => {
      const tag = normalizeTag(input.body.tag)
      if (!tag) throw new InvalidRequestError('Not a hashtag', 'InvalidTag')
      const category = input.body.category
      if (category !== undefined && !isCategoryId(category)) {
        throw new InvalidRequestError('Unknown category', 'UnknownCategory')
      }
      const before = await getTagCategory(db, tag)
      if (category === undefined) {
        const cleared = await clearTagCategory(db, tag)
        if (cleared) {
          await opts.audit?.record({
            actor: did(auth),
            action: 'tag.category.clear',
            subject: tag,
            details: { was: before?.category, source: before?.source },
          })
        }
        return { encoding: 'application/json' as const, body: { tag } }
      }
      const row = await setAdminCategory(db, tag, category)
      await opts.audit?.record({
        actor: did(auth),
        action: 'tag.category.set',
        subject: tag,
        details: { category, was: before?.category, source: before?.source },
      })
      return {
        encoding: 'application/json' as const,
        body: { tag, view: tagCategoryView(row) },
      }
    },
  })

  server.add(safety.admin.listTagCategories, {
    auth: adminAuth(safety.admin.listTagCategories.$lxm),
    handler: async ({ params }) => {
      const page = await listTagCategories(db, {
        category: params.category,
        source: params.source,
        query: params.query,
        limit: params.limit ?? 50,
        cursor: params.cursor,
      }).catch((err: unknown) => {
        if (err instanceof MalformedCursorError) {
          throw new InvalidRequestError('Malformed cursor')
        }
        throw err
      })
      return {
        encoding: 'application/json' as const,
        body: { tags: page.rows.map(tagCategoryView), cursor: page.cursor },
      }
    },
  })
}
