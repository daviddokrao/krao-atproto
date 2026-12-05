import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { type Database, createDb, migrateDb } from '../db.js'
import { FakeTagClassifier, type TagClassifier } from './classifier.js'
import { setAdminCategory, setAiCategory } from './tag-store.js'
import {
  type PostTextReader,
  TagWorker,
  type TagWorkerOptions,
  cleanSample,
} from './tag-worker.js'
import { costOfDay, dayOf, estimateCostUsd } from './usage.js'

const NOW = Date.parse('2026-12-05T12:00:00Z')
const DAY = 24 * 60 * 60 * 1000

describe('cleanSample', () => {
  it('removes mentions, links, DIDs, wallets and phone numbers', () => {
    expect(
      cleanSample(
        'Hi @alice.krao.net and @bob: see https://scam.example/x?a=1 or www.x.io ' +
          'did:plc:abc123 0x' +
          'a'.repeat(40) +
          ' call +84 912 345 678  #defi is   great',
      ),
    ).toBe('Hi and : see or call #defi is great')
  })

  it('caps the length at 280 characters', () => {
    expect([...cleanSample('đ'.repeat(500))]).toHaveLength(280)
  })

  it('is empty when nothing is left', () => {
    expect(cleanSample('@a https://b.c')).toBe('')
  })
})

describe('usage costs', () => {
  it('prices tokens per model, with cache reads at a tenth', () => {
    const usage = {
      inputTokens: 1_000_000,
      outputTokens: 1_000_000,
      cacheReadTokens: 1_000_000,
      cacheWriteTokens: 0,
    }
    expect(estimateCostUsd('claude-opus-5-5', usage)).toBeCloseTo(24.4)
    expect(estimateCostUsd('claude-haiku-5-5', usage)).toBeCloseTo(0.61)
    expect(estimateCostUsd('claude-sonnet-5-5', usage)).toBeCloseTo(12.2)
    expect(estimateCostUsd('fake', usage)).toBe(0)
    // Unknown models are priced like the dearest
    expect(estimateCostUsd('claude-future-9', usage)).toBeCloseTo(24.4)
  })
})

describe('TagWorker', () => {
  let db: Database
  let now: number

  beforeEach(async () => {
    db = createDb(':memory:')
    await migrateDb(db)
    now = NOW
  })

  afterEach(async () => {
    await db.destroy()
  })

  const post = (n: number, did: string, tags: string[], at = NOW - DAY) =>
    db
      .insertInto('feed_tag')
      .values(
        tags.map((tag) => ({
          uri: `at://${did}/app.bsky.feed.post/${n}`,
          did,
          tag,
          indexedAt: new Date(at).toISOString(),
        })),
      )
      .execute()

  const worker = (
    classifier: TagClassifier,
    opts: Partial<TagWorkerOptions> = {},
  ) =>
    new TagWorker(db, {
      classifier,
      now: () => now,
      trendingTop: 2,
      minPosts: 3,
      ...opts,
    })

  const categories = async () =>
    Object.fromEntries(
      (await db.selectFrom('tag_category').selectAll().execute()).map((r) => [
        r.tag,
        `${r.category}/${r.source}`,
      ]),
    )

  it('picks the top hashtags and those in enough posts, never admin ones', async () => {
    // web3: 4 posts, defi: 3, nft: 2, rare: 1, lonely: 1
    for (let i = 0; i < 4; i++) await post(i, `did:${i}`, ['web3'])
    for (let i = 4; i < 7; i++) await post(i, `did:${i}`, ['defi'])
    for (let i = 7; i < 9; i++) await post(i, `did:${i}`, ['nft'])
    await post(9, 'did:9', ['rare'])
    await post(10, 'did:10', ['lonely'])
    // Last month's posts do not count
    await post(11, 'did:11', ['old', 'old2', 'old3'], NOW - 30 * DAY)
    await setAdminCategory(db, 'web3', 'crypto', NOW)

    const fake = new FakeTagClassifier()
    const w = worker(fake)
    // top 2 are web3 and defi; defi also has 3 posts; web3 is the admin's
    expect(await w.selectTags()).toEqual(['defi'])
    expect(await w.round()).toMatchObject({ due: 1, classified: 1 })
    expect(fake.asked).toEqual(['defi'])
    expect(await categories()).toEqual({
      web3: 'crypto/admin',
      defi: 'defi/ai',
    })
    // Nothing is asked twice
    expect(await w.round()).toMatchObject({ due: 0, classified: 0 })
  })

  it('makes AI categories again after 30 days, but not before', async () => {
    for (let i = 0; i < 3; i++) await post(i, `did:${i}`, ['defi'])
    const fake = new FakeTagClassifier()
    const w = worker(fake)
    await w.round()
    expect(fake.asked).toEqual(['defi'])

    now = NOW + 29 * DAY
    for (let i = 3; i < 6; i++) await post(i, `did:${i}`, ['defi'], now - DAY)
    expect(await w.selectTags()).toEqual([])
    now = NOW + 31 * DAY
    for (let i = 6; i < 9; i++) await post(i, `did:${i}`, ['defi'], now - DAY)
    expect(await w.selectTags()).toEqual(['defi'])
    await w.round()
    expect(fake.asked).toEqual(['defi', 'defi'])
  })

  it('does not let an AI answer replace an admin category', async () => {
    await setAiCategory(db, {
      tag: 'defi',
      category: 'nft',
      confidence: 0.5,
      model: 'm',
    })
    await setAdminCategory(db, 'defi', 'spam')
    await setAiCategory(db, {
      tag: 'defi',
      category: 'news',
      confidence: 1,
      model: 'm',
    })
    expect(await categories()).toEqual({ defi: 'spam/admin' })
  })

  it('keeps an admin category set while the AI was working', async () => {
    for (let i = 0; i < 3; i++) await post(i, `did:${i}`, ['defi'])
    const slow: TagClassifier = {
      model: 'm',
      classifyTags: async (items) => {
        await setAdminCategory(db, 'defi', 'news')
        return items.map((i) => ({
          tag: i.tag,
          category: 'crypto',
          confidence: 0.9,
        }))
      },
    }
    await worker(slow).round()
    expect(await categories()).toEqual({ defi: 'news/admin' })
  })

  it('batches the hashtags and records usage with its estimated cost', async () => {
    for (let i = 0; i < 5; i++) await post(i, `did:${i}`, [`tag${i}`])
    const calls: number[] = []
    const priced: TagClassifier = {
      model: 'claude-opus-5-5',
      classifyTags: async (items, onUsage) => {
        calls.push(items.length)
        onUsage?.({
          inputTokens: 1000,
          outputTokens: 500,
          cacheReadTokens: 2000,
          cacheWriteTokens: 0,
        })
        return items.map((i) => ({
          tag: i.tag,
          category: 'other',
          confidence: 0.5,
        }))
      },
    }
    const result = await worker(priced, {
      trendingTop: 10,
      batchSize: 2,
      dailyBudgetUsd: 100,
    }).round()
    expect(result.classified).toBe(5)
    expect(calls).toEqual([2, 2, 1])
    // 3 calls x ($0.004 + $0.01 + $0.0008)
    expect(await costOfDay(db, dayOf(NOW))).toBeCloseTo(3 * 0.0148)
    const [row] = await db.selectFrom('ai_usage').selectAll().execute()
    expect(row).toMatchObject({
      day: '2026-12-05',
      model: 'claude-opus-5-5',
      inputTokens: 1000,
      outputTokens: 500,
      cacheReadTokens: 2000,
    })
  })

  it('stops at the daily budget and says so once a day', async () => {
    for (let i = 0; i < 4; i++) await post(i, `did:${i}`, [`tag${i}`])
    await db
      .insertInto('ai_usage')
      .values({
        day: dayOf(NOW),
        model: 'm',
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        costUsd: 5,
        createdAt: new Date(NOW).toISOString(),
      })
      .execute()
    const fake = new FakeTagClassifier()
    const alert = vi.fn(async (_text: string) => {})
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const w = worker(fake, { trendingTop: 10, dailyBudgetUsd: 5, alert })
    expect(await w.round()).toMatchObject({ classified: 0, stopped: 'budget' })
    expect(await w.round()).toMatchObject({ stopped: 'budget' })
    expect(fake.asked).toEqual([])
    expect(alert).toHaveBeenCalledTimes(1)
    expect(alert.mock.calls[0][0]).toContain('KRAO_AI_DAILY_BUDGET_USD')

    // The next day (UTC) has a new budget, and a new alert if it runs out
    now = NOW + DAY
    expect(await w.round()).toMatchObject({ classified: 4 })
    warn.mockRestore()
  })

  it('stops a round after the budget is used mid-way', async () => {
    for (let i = 0; i < 4; i++) await post(i, `did:${i}`, [`tag${i}`])
    const dear: TagClassifier = {
      model: 'claude-opus-5-5',
      classifyTags: async (items, onUsage) => {
        onUsage?.({
          inputTokens: 1_000_000,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
        })
        return items.map((i) => ({
          tag: i.tag,
          category: 'news',
          confidence: 1,
        }))
      },
    }
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const result = await worker(dear, {
      trendingTop: 10,
      batchSize: 2,
      dailyBudgetUsd: 3,
    }).round()
    expect(result).toMatchObject({ classified: 2, stopped: 'budget' })
    warn.mockRestore()
  })

  it('stores unsure spam as other, and sure spam as spam', async () => {
    await post(1, 'did:1', ['maybe'])
    await post(2, 'did:2', ['sure'])
    const spammy: TagClassifier = {
      model: 'm',
      classifyTags: async (items) =>
        items.map((i) => ({
          tag: i.tag,
          category: 'spam',
          confidence: i.tag === 'sure' ? 0.95 : 0.4,
        })),
    }
    await worker(spammy, { trendingTop: 10 }).round()
    expect(await categories()).toEqual({ maybe: 'other/ai', sure: 'spam/ai' })
  })

  it('drops answers that are not for the batch or not a category', async () => {
    await post(1, 'did:1', ['asked'])
    const bad: TagClassifier = {
      model: 'm',
      classifyTags: async () => [
        { tag: 'surprise', category: 'news', confidence: 1 },
        { tag: 'asked', category: 'not-a-category', confidence: 1 },
      ],
    }
    const w = worker(bad, { trendingTop: 10 })
    expect(await w.round()).toMatchObject({ due: 1, classified: 0 })
    expect(await categories()).toEqual({})
    // No answer: not asked again at once
    expect(await w.selectTags()).toEqual([])
    now = NOW + 2 * DAY
    await post(2, 'did:2', ['asked'], now - DAY)
    expect(await w.selectTags()).toEqual(['asked'])
  })

  it('stops on errors, and pauses for a long while after a bad key', async () => {
    await post(1, 'did:1', ['asked'])
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    const Anthropic = (await import('@anthropic-ai/sdk')).default
    let failure: unknown = new Error('network')
    const broken: TagClassifier = {
      model: 'm',
      classifyTags: vi.fn(async () => {
        throw failure
      }),
    }
    const w = worker(broken, { trendingTop: 10 })
    expect(await w.round()).toMatchObject({ stopped: 'error' })
    expect(await w.round()).toMatchObject({ stopped: 'error' })
    failure = new Anthropic.AuthenticationError(
      401,
      { type: 'error', error: { type: 'authentication_error', message: 'x' } },
      'invalid x-api-key',
      new Headers(),
    )
    expect(await w.round()).toMatchObject({ stopped: 'error' })
    expect(await w.round()).toMatchObject({ stopped: 'paused' })
    expect(broken.classifyTags).toHaveBeenCalledTimes(3)
    err.mockRestore()
  })

  describe('sample posts', () => {
    const texts = new Map<string, string>()
    const reader: PostTextReader = {
      read: async (uri) => texts.get(uri) ?? null,
    }

    it('are cleaned, from different authors first, and never gated or unsafe', async () => {
      await post(1, 'did:a', ['defi'], NOW - 1 * DAY)
      await post(2, 'did:a', ['defi'], NOW - 1.1 * DAY)
      await post(3, 'did:b', ['defi'], NOW - 1.2 * DAY)
      await post(4, 'did:c', ['defi'], NOW - 1.3 * DAY)
      await post(5, 'did:d', ['defi'], NOW - 1.4 * DAY)
      await post(6, 'did:e', ['defi'], NOW - 1.5 * DAY)
      const uri = (n: number, did: string) =>
        `at://${did}/app.bsky.feed.post/${n}`
      texts.set(uri(1, 'did:a'), 'one @friend https://x.test')
      texts.set(uri(2, 'did:a'), 'two by the same author')
      texts.set(uri(3, 'did:b'), 'three')
      texts.set(uri(4, 'did:c'), 'four is gated')
      texts.set(uri(5, 'did:d'), 'five is unsafe')
      texts.set(uri(6, 'did:e'), 'six')
      await db
        .insertInto('gate_rule')
        .values({
          uri: 'at://did:c/net.krao.gate.rule/1',
          did: 'did:c',
          subject: uri(4, 'did:c'),
          conditions: '[]',
          match: 'all',
          service: 'did:web:gate',
          createdAt: new Date(NOW).toISOString(),
          indexedAt: new Date(NOW).toISOString(),
        })
        .execute()
      await db
        .insertInto('unsafe_post')
        .values({
          uri: uri(5, 'did:d'),
          did: 'did:d',
          domain: 'scam.test',
          flaggedAt: new Date(NOW).toISOString(),
        })
        .execute()
      const w = worker(new FakeTagClassifier(), { postText: reader })
      expect(await w.samplesFor('defi')).toEqual(['one', 'three', 'six'])
    })

    it('are all that the model gets: no authors, no handles', async () => {
      await post(1, 'did:plc:secret', ['defi'])
      texts.set(
        'at://did:plc:secret/app.bsky.feed.post/1',
        'gm @alice.krao.net from did:plc:secret',
      )
      const seen: unknown[] = []
      const spy: TagClassifier = {
        model: 'm',
        classifyTags: async (items) => {
          seen.push(...items)
          return []
        },
      }
      await worker(spy, { trendingTop: 10, postText: reader }).round()
      expect(seen).toEqual([{ tag: 'defi', samples: ['gm from'] }])
      expect(JSON.stringify(seen)).not.toContain('secret')
    })
  })
})
