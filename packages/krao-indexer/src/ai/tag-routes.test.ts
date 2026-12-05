import { once } from 'node:events'
import type http from 'node:http'
import type { AddressInfo } from 'node:net'
import express from 'express'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Secp256k1Keypair } from '@atproto/crypto'
import type { IdResolver } from '@atproto/identity'
import { createServer, createServiceJwt } from '@atproto/xrpc-server'
import type { AdminAuditEntry } from '../admin-roles.js'
import { type Database, createDb, migrateDb } from '../db.js'
import { setPostTags, tagsByCategory, trendingTags } from '../discovery.js'
import { addTagCategoryRoutes } from './tag-routes.js'
import { setAdminCategory, setAiCategory } from './tag-store.js'

const GATE_DID = 'did:web:gate.test'
const ADMIN = 'did:plc:admin'
const USER = 'did:plc:user'
const NSID = 'net.krao.safety.admin'

describe('hashtag categories', () => {
  let db: Database
  let server: http.Server
  let base: string
  let keys: Map<string, Secp256k1Keypair>
  let audit: AdminAuditEntry[]

  beforeEach(async () => {
    db = createDb(':memory:')
    await migrateDb(db)
    keys = new Map([
      [ADMIN, await Secp256k1Keypair.create()],
      [USER, await Secp256k1Keypair.create()],
    ])
    const idResolver = {
      did: {
        resolveAtprotoKey: async (did: string) => keys.get(did)!.did(),
      },
    } as unknown as IdResolver
    audit = []
    const xrpc = createServer([], {})
    addTagCategoryRoutes(xrpc, db, {
      idResolver,
      gateDid: GATE_DID,
      admins: new Set([ADMIN]),
      audit: { record: async (entry) => void audit.push(entry) },
    })
    const app = express()
    app.use(xrpc.router)
    server = app.listen(0)
    await once(server, 'listening')
    base = `http://localhost:${(server.address() as AddressInfo).port}`
  })

  afterEach(async () => {
    server.close()
    await db.destroy()
  })

  const ai = (tag: string, category: string, confidence = 0.9) =>
    setAiCategory(db, { tag, category, confidence, model: 'fake' })

  /** `n` posts with the tags, by different accounts */
  const posts = async (tags: string[], n: number, did = 'did:poster') => {
    for (let i = 0; i < n; i++) {
      await setPostTags(
        db,
        `at://${did}${i}/app.bsky.feed.post/${tags.join('-')}`,
        `${did}${i}`,
        tags,
      )
    }
  }

  const get = async (method: string, query = '', as?: string) => {
    const headers: Record<string, string> = {}
    if (as) {
      const token = await createServiceJwt({
        iss: as,
        aud: GATE_DID,
        lxm: method,
        keypair: keys.get(as)!,
      })
      headers.authorization = `Bearer ${token}`
    }
    const res = await fetch(`${base}/xrpc/${method}?${query}`, { headers })
    return { status: res.status, body: (await res.json()) as any }
  }

  const post = async (method: string, body: unknown, as?: string) => {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
    }
    if (as) {
      const token = await createServiceJwt({
        iss: as,
        aud: GATE_DID,
        lxm: method,
        keypair: keys.get(as)!,
      })
      headers.authorization = `Bearer ${token}`
    }
    const res = await fetch(`${base}/xrpc/${method}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    })
    return { status: res.status, body: (await res.json()) as any }
  }

  describe('trending and discovery', () => {
    it('trending carries the category and leaves spam out', async () => {
      await posts(['web3'], 3)
      await posts(['scamcoin'], 5)
      await posts(['uncategorized'], 2)
      await ai('web3', 'crypto')
      await ai('scamcoin', 'spam')
      const tags = await trendingTags(db, 10)
      expect(tags.map((t) => [t.tag, t.category])).toEqual([
        ['web3', 'crypto'],
        ['uncategorized', undefined],
      ])
      // An admin's spam hides too, and an admin can bring a tag back
      await setAdminCategory(db, 'web3', 'spam')
      await setAdminCategory(db, 'scamcoin', 'news')
      expect(
        (await trendingTags(db, 10)).map((t) => [t.tag, t.category]),
      ).toEqual([
        ['scamcoin', 'news'],
        ['uncategorized', undefined],
      ])
    })

    it('lists the tags of a category by use this week, never spam', async () => {
      await posts(['a'], 3)
      await posts(['b'], 3)
      await posts(['c'], 1)
      await posts(['d'], 9)
      await posts(['scamcoin'], 4)
      await ai('a', 'defi')
      await ai('b', 'defi')
      await ai('c', 'defi')
      await ai('d', 'nft')
      await ai('scamcoin', 'spam')
      // Old use does not count
      await db
        .insertInto('feed_tag')
        .values({
          uri: 'at://x/app.bsky.feed.post/old',
          did: 'did:x',
          tag: 'oldtag',
          indexedAt: new Date(Date.now() - 30 * 86400_000).toISOString(),
        })
        .execute()
      await ai('oldtag', 'defi')

      const res = await get(
        'net.krao.discovery.getTagsByCategory',
        'category=defi',
      )
      expect(res.body.tags).toEqual([
        { tag: 'a', postCount: 3, category: 'defi' },
        { tag: 'b', postCount: 3, category: 'defi' },
        { tag: 'c', postCount: 1, category: 'defi' },
      ])
      expect(
        (await get('net.krao.discovery.getTagsByCategory', 'category=spam'))
          .body.tags,
      ).toEqual([])
      expect(
        (await get('net.krao.discovery.getTagsByCategory', 'category=nope'))
          .body.error,
      ).toBe('UnknownCategory')
    })

    it('pages through a category', async () => {
      await posts(['a'], 3)
      await posts(['b'], 3)
      await posts(['c'], 1)
      for (const t of ['a', 'b', 'c']) await ai(t, 'defi')
      const first = await get(
        'net.krao.discovery.getTagsByCategory',
        'category=defi&limit=2',
      )
      expect(first.body.tags.map((t: any) => t.tag)).toEqual(['a', 'b'])
      const second = await get(
        'net.krao.discovery.getTagsByCategory',
        `category=defi&limit=2&cursor=${encodeURIComponent(first.body.cursor)}`,
      )
      expect(second.body.tags.map((t: any) => t.tag)).toEqual(['c'])
      expect(second.body.cursor).toBeUndefined()
      await expect(
        tagsByCategory(db, 'defi', { limit: 2, cursor: 'garbage' }),
      ).rejects.toThrow('Malformed cursor')
    })

    it('hides hashtags of hidden accounts and unsafe posts', async () => {
      await posts(['a'], 1, 'did:hidden')
      await posts(['b'], 1, 'did:flagged')
      await ai('a', 'defi')
      await ai('b', 'defi')
      await db
        .insertInto('hidden_actor')
        .values({ did: 'did:hidden0', status: 'takendown', since: 'x' })
        .execute()
      await db
        .insertInto('unsafe_post')
        .values({
          uri: 'at://did:flagged0/app.bsky.feed.post/b',
          did: 'did:flagged0',
          domain: 'bad.test',
          flaggedAt: 'x',
        })
        .execute()
      expect(await tagsByCategory(db, 'defi', { limit: 10 })).toEqual({
        tags: [],
      })
    })

    it('names the categories in Vietnamese and English', async () => {
      const { body } = await get('net.krao.discovery.getTagCategories')
      const ids = body.categories.map((c: any) => c.id)
      expect(ids).toEqual([
        'crypto',
        'defi',
        'nft',
        'news',
        'tech',
        'entertainment',
        'sports',
        'lifestyle',
        'community',
        'spam',
        'other',
      ])
      expect(body.categories.find((c: any) => c.id === 'news')).toEqual({
        id: 'news',
        vi: 'Tin tức',
        en: 'News',
        listable: true,
      })
      expect(body.categories.find((c: any) => c.id === 'spam').listable).toBe(
        false,
      )
    })
  })

  describe('admin methods', () => {
    it('need an admin account', async () => {
      const set = `${NSID}.setTagCategory`
      const list = `${NSID}.listTagCategories`
      expect((await post(set, { tag: 'a', category: 'nft' })).status).toBe(401)
      expect((await get(list)).status).toBe(401)
      expect(
        (await post(set, { tag: 'a', category: 'nft' }, USER)).status,
      ).toBe(403)
      expect((await get(list, '', USER)).status).toBe(403)
      expect(await db.selectFrom('tag_category').selectAll().execute()).toEqual(
        [],
      )
      expect(audit).toEqual([])
    })

    it('set a category that the AI then leaves alone, and log it', async () => {
      const set = `${NSID}.setTagCategory`
      await ai('#airdrop'.slice(1), 'spam')
      const res = await post(
        set,
        { tag: '#AirDrop', category: 'crypto' },
        ADMIN,
      )
      expect(res.status).toBe(200)
      expect(res.body).toMatchObject({
        tag: 'airdrop',
        view: {
          tag: 'airdrop',
          category: 'crypto',
          confidence: 100,
          source: 'admin',
        },
      })
      await ai('airdrop', 'spam')
      const row = await db
        .selectFrom('tag_category')
        .selectAll()
        .executeTakeFirst()
      expect(row).toMatchObject({ category: 'crypto', source: 'admin' })
      expect(audit).toEqual([
        {
          actor: ADMIN,
          action: 'tag.category.set',
          subject: 'airdrop',
          details: { category: 'crypto', was: 'spam', source: 'ai' },
        },
      ])
    })

    it('clear a category, so that the AI can classify it again', async () => {
      const set = `${NSID}.setTagCategory`
      await setAdminCategory(db, 'x', 'news')
      const res = await post(set, { tag: 'x' }, ADMIN)
      expect(res.body).toEqual({ tag: 'x' })
      expect(await db.selectFrom('tag_category').selectAll().execute()).toEqual(
        [],
      )
      expect(audit.map((a) => a.action)).toEqual(['tag.category.clear'])
      // Clearing nothing is not logged
      await post(set, { tag: 'x' }, ADMIN)
      expect(audit).toHaveLength(1)
    })

    it('refuse unknown categories and empty tags', async () => {
      const set = `${NSID}.setTagCategory`
      expect(
        (await post(set, { tag: 'x', category: 'finance' }, ADMIN)).body.error,
      ).toBe('UnknownCategory')
      expect((await post(set, { tag: '  #  ' }, ADMIN)).body.error).toBe(
        'InvalidTag',
      )
    })

    it('list by category and source, newest first, with pages', async () => {
      const list = `${NSID}.listTagCategories`
      const at = (tag: string, category: string, ms: number) =>
        setAiCategory(db, {
          tag,
          category,
          confidence: 0.5,
          model: 'fake',
          now: ms,
        })
      await at('a', 'defi', 1000)
      await at('b', 'defi', 2000)
      await at('c', 'nft', 3000)
      await setAdminCategory(db, 'd', 'defi', 4000)
      const all = await get(list, '', ADMIN)
      expect(all.body.tags.map((t: any) => t.tag)).toEqual(['d', 'c', 'b', 'a'])
      expect(all.body.tags[3]).toMatchObject({
        tag: 'a',
        category: 'defi',
        confidence: 50,
        source: 'ai',
        model: 'fake',
      })
      expect(
        (await get(list, 'category=defi&source=ai', ADMIN)).body.tags.map(
          (t: any) => t.tag,
        ),
      ).toEqual(['b', 'a'])
      expect(
        (await get(list, 'query=C', ADMIN)).body.tags.map((t: any) => t.tag),
      ).toEqual(['c'])
      const first = await get(list, 'limit=3', ADMIN)
      const second = await get(
        list,
        `limit=3&cursor=${encodeURIComponent(first.body.cursor)}`,
        ADMIN,
      )
      expect(second.body.tags.map((t: any) => t.tag)).toEqual(['a'])
      expect(second.body.cursor).toBeUndefined()
      expect((await get(list, 'cursor=%25%25', ADMIN)).status).toBe(400)
    })
  })
})
