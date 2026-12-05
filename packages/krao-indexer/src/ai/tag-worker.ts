import { sql } from 'kysely'
import { AtUri } from '@atproto/syntax'
import { type Database, visibleDid } from '../db.js'
import type { AlertSender } from './alert.js'
import {
  type TagClassifier,
  type TagInput,
  type TokenUsage,
  isFatalAiError,
} from './classifier.js'
import {
  OTHER_CATEGORY,
  SPAM_CATEGORY,
  isCategoryId,
} from './tag-categories.js'
import { setAiCategory } from './tag-store.js'
import { costOfDay, dayOf, recordUsage } from './usage.js'

/*
 * M36: gives hashtags a category. Every round picks the hashtags that are in
 * this week's top trending (or used in at least `minPosts` posts this week)
 * and have no category, or an AI category older than `refreshMs`; admin
 * categories are never touched. Each hashtag goes to the model once, with up
 * to three public sample posts (text only: no author, no mentions, no links).
 */

const DAY_MS = 24 * 60 * 60 * 1000
const WEEK_MS = 7 * DAY_MS

/** Sample posts per hashtag, and their length */
const MAX_SAMPLES = 3
const MAX_SAMPLE_CHARS = 280
/** Posts looked at to find the samples (some are gone, some are empty) */
const SAMPLE_CANDIDATES = 8
/** Hashtags the model gave no usable answer for are not asked again this long */
const NO_ANSWER_RETRY_MS = DAY_MS
/** After an error that a retry does not fix (a bad API key) */
const FATAL_PAUSE_MS = 6 * 60 * 60 * 1000

export interface PostTextReader {
  /** The text of a public post; null when it is gone or has none */
  read(uri: string): Promise<string | null>
}

/** Post text from Krao's PDS: the indexer keeps no post text of its own */
export class PdsPostTextReader implements PostTextReader {
  constructor(
    private pdsUrl: string,
    private fetchFn: typeof fetch = fetch,
  ) {}

  async read(uri: string): Promise<string | null> {
    try {
      const at = new AtUri(uri)
      const url = new URL('/xrpc/com.atproto.repo.getRecord', this.pdsUrl)
      url.searchParams.set('repo', at.host)
      url.searchParams.set('collection', at.collection)
      url.searchParams.set('rkey', at.rkey)
      const res = await this.fetchFn(url, {
        signal: AbortSignal.timeout(5_000),
      })
      if (!res.ok) return null
      const body = (await res.json()) as { value?: { text?: unknown } }
      return typeof body.value?.text === 'string' ? body.value.text : null
    } catch {
      return null
    }
  }
}

/**
 * A post's text as the model sees it: no @mentions, links, DIDs, wallet
 * addresses or phone numbers, collapsed whitespace, at most 280 characters.
 * Empty when nothing is left.
 */
export function cleanSample(text: string): string {
  const cleaned = text
    .replace(/https?:\/\/\S+/gi, ' ')
    .replace(/\bwww\.\S+/gi, ' ')
    .replace(/did:[a-z]+:[\w.:%-]+/gi, ' ')
    .replace(/\b0x[0-9a-f]{40}\b/gi, ' ')
    .replace(/@[\w.-]+/g, ' ')
    .replace(/\+?\d[\d\s.()-]{7,}\d/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return [...cleaned].slice(0, MAX_SAMPLE_CHARS).join('')
}

export type TagWorkerOptions = {
  classifier: TagClassifier
  /** Where sample posts come from (default: none, tags go without samples) */
  postText?: PostTextReader
  /** Time between rounds (default 10 minutes) */
  intervalMs?: number
  /** This many of the week's top hashtags count (default 50) */
  trendingTop?: number
  /** ...and every hashtag in at least this many posts this week (default 5) */
  minPosts?: number
  /** Hashtags per model call (default 50) */
  batchSize?: number
  /** Hashtags per round (default 200) */
  maxTagsPerRound?: number
  /** An AI category is made again after this long (default 30 days) */
  refreshMs?: number
  /** Estimated US dollars the AI may cost per UTC day (default 5) */
  dailyBudgetUsd?: number
  /**
   * The AI's spam verdict hides a hashtag, so it counts only above this
   * confidence (default 0.7); below it the hashtag is "other"
   */
  spamMinConfidence?: number
  /** Told when the daily budget is used up (once a day) */
  alert?: AlertSender
  now?: () => number
}

export type RoundResult = {
  /** Hashtags due for a category */
  due: number
  /** Hashtags that got one */
  classified: number
  stopped?: 'budget' | 'error' | 'paused' | 'busy'
}

export class TagWorker {
  private timer?: NodeJS.Timeout
  private running = false
  private destroyed = false
  private pausedUntil = 0
  private alertedDay?: string
  /** Hashtags the model gave no answer for: when to try again */
  private noAnswer = new Map<string, number>()

  private opts: Required<
    Omit<TagWorkerOptions, 'classifier' | 'postText' | 'alert'>
  >

  constructor(
    private db: Database,
    private cfg: TagWorkerOptions,
  ) {
    this.opts = {
      intervalMs: cfg.intervalMs ?? 10 * 60 * 1000,
      trendingTop: cfg.trendingTop ?? 50,
      minPosts: cfg.minPosts ?? 5,
      batchSize: cfg.batchSize ?? 50,
      maxTagsPerRound: cfg.maxTagsPerRound ?? 200,
      refreshMs: cfg.refreshMs ?? 30 * DAY_MS,
      dailyBudgetUsd: cfg.dailyBudgetUsd ?? 5,
      spamMinConfidence: cfg.spamMinConfidence ?? 0.7,
      now: cfg.now ?? Date.now,
    }
  }

  start() {
    const schedule = (delay: number) => {
      if (this.destroyed) return
      this.timer = setTimeout(() => {
        void this.round()
          .catch((err: unknown) =>
            console.error('Krao AI: hashtag round failed', err),
          )
          .finally(() => schedule(this.opts.intervalMs))
      }, delay)
      this.timer.unref()
    }
    // The first round soon after start, not a full interval later
    schedule(Math.min(this.opts.intervalMs, 30_000))
  }

  destroy() {
    this.destroyed = true
    clearTimeout(this.timer)
  }

  /** Hashtags to classify now, most used first (see the class comment) */
  async selectTags(): Promise<string[]> {
    const now = this.opts.now()
    const since = new Date(now - WEEK_MS).toISOString()
    const counts = await this.db
      .selectFrom('feed_tag')
      .select(['tag', sql<number>`count(distinct uri)`.as('postCount')])
      .where('indexedAt', '>=', since)
      .where(visibleDid('did'))
      .where('uri', 'not in', (eb) =>
        eb.selectFrom('unsafe_post').select('uri'),
      )
      .groupBy('tag')
      .orderBy('postCount', 'desc')
      .orderBy('tag', 'asc')
      .limit(2000)
      .execute()
    const candidates = counts
      .filter(
        (row, i) =>
          i < this.opts.trendingTop ||
          Number(row.postCount) >= this.opts.minPosts,
      )
      .map((row) => row.tag)
    if (!candidates.length) return []
    const staleBefore = new Date(now - this.opts.refreshMs).toISOString()
    const known = new Map<string, { source: string; classifiedAt: string }>()
    for (let i = 0; i < candidates.length; i += 500) {
      const rows = await this.db
        .selectFrom('tag_category')
        .select(['tag', 'source', 'classifiedAt'])
        .where('tag', 'in', candidates.slice(i, i + 500))
        .execute()
      for (const row of rows) known.set(row.tag, row)
    }
    return candidates
      .filter((tag) => {
        const category = known.get(tag)
        if (category) {
          // Admins win; AI categories are made again after a while
          if (category.source !== 'ai') return false
          if (category.classifiedAt >= staleBefore) return false
        }
        return (this.noAnswer.get(tag) ?? 0) <= now
      })
      .slice(0, this.opts.maxTagsPerRound)
  }

  /** Up to three cleaned sample posts of the hashtag (this week's, newest first) */
  async samplesFor(tag: string): Promise<string[]> {
    const reader = this.cfg.postText
    if (!reader) return []
    const since = new Date(this.opts.now() - WEEK_MS).toISOString()
    const rows = await this.db
      .selectFrom('feed_tag')
      .select(['uri', 'did'])
      .where('tag', '=', tag)
      .where('indexedAt', '>=', since)
      .where(visibleDid('did'))
      .where('uri', 'not in', (eb) =>
        eb.selectFrom('unsafe_post').select('uri'),
      )
      // Gated posts are not public
      .where('uri', 'not in', (eb) =>
        eb.selectFrom('gate_rule').select('subject'),
      )
      .orderBy('indexedAt', 'desc')
      .limit(40)
      .execute()
    // Different authors first: three posts of one account say little
    const authors = new Set<string>()
    const first: typeof rows = []
    const more: typeof rows = []
    for (const row of rows) {
      ;(authors.has(row.did) ? more : first).push(row)
      authors.add(row.did)
    }
    const uris = [...new Set([...first, ...more].map((r) => r.uri))].slice(
      0,
      SAMPLE_CANDIDATES,
    )
    const samples: string[] = []
    for (const uri of uris) {
      const text = await reader.read(uri)
      const sample = text ? cleanSample(text) : ''
      if (sample) samples.push(sample)
      if (samples.length >= MAX_SAMPLES) break
    }
    return samples
  }

  /** One pass: picks the hashtags due and classifies them in batches */
  async round(): Promise<RoundResult> {
    if (this.running) return { due: 0, classified: 0, stopped: 'busy' }
    const now = this.opts.now()
    if (now < this.pausedUntil)
      return { due: 0, classified: 0, stopped: 'paused' }
    this.running = true
    try {
      const tags = await this.selectTags()
      const result: RoundResult = { due: tags.length, classified: 0 }
      for (let i = 0; i < tags.length; i += this.opts.batchSize) {
        if (this.destroyed) break
        if (await this.overBudget()) {
          result.stopped = 'budget'
          break
        }
        const batch = tags.slice(i, i + this.opts.batchSize)
        try {
          result.classified += await this.classifyBatch(batch)
        } catch (err) {
          console.error('Krao AI: classifying hashtags failed', err)
          result.stopped = 'error'
          if (isFatalAiError(err)) this.pausedUntil = now + FATAL_PAUSE_MS
          break
        }
      }
      return result
    } finally {
      this.running = false
    }
  }

  /** Whether today's estimated cost is used up; tells the admins once a day */
  private async overBudget(): Promise<boolean> {
    const day = dayOf(this.opts.now())
    const spent = await costOfDay(this.db, day)
    if (spent < this.opts.dailyBudgetUsd) return false
    if (this.alertedDay !== day) {
      this.alertedDay = day
      const text =
        `AI budget used up for ${day}: about $${spent.toFixed(2)} of ` +
        `$${this.opts.dailyBudgetUsd} (KRAO_AI_DAILY_BUDGET_USD). ` +
        'Hashtag classification stops until tomorrow (UTC).'
      console.warn(`Krao AI: ${text}`)
      await this.cfg.alert?.(text).catch((err: unknown) => {
        console.error('Krao AI: could not send the budget alert', err)
      })
    }
    return true
  }

  private async classifyBatch(tags: string[]): Promise<number> {
    const items: TagInput[] = []
    for (const tag of tags) {
      items.push({ tag, samples: await this.samplesFor(tag) })
    }
    const usages: TokenUsage[] = []
    let results
    try {
      results = await this.cfg.classifier.classifyTags(items, (u) =>
        usages.push(u),
      )
    } finally {
      // Failed calls can cost too (refused or cut-off answers)
      for (const usage of usages) {
        await recordUsage(
          this.db,
          this.cfg.classifier.model,
          usage,
          this.opts.now(),
        )
      }
    }
    const now = this.opts.now()
    let stored = 0
    const answered = new Set<string>()
    for (const result of results) {
      // Whatever the model returned is checked again before it is stored
      if (!tags.includes(result.tag) || !isCategoryId(result.category)) continue
      answered.add(result.tag)
      const unsureSpam =
        result.category === SPAM_CATEGORY &&
        result.confidence < this.opts.spamMinConfidence
      await setAiCategory(this.db, {
        tag: result.tag,
        category: unsureSpam ? OTHER_CATEGORY : result.category,
        confidence: result.confidence,
        model: this.cfg.classifier.model,
        now,
      })
      stored++
    }
    for (const tag of tags) {
      if (!answered.has(tag)) this.noAnswer.set(tag, now + NO_ANSWER_RETRY_MS)
    }
    return stored
  }
}
