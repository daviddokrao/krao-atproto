import type { Database } from '../db.js'
import type { TokenUsage } from './classifier.js'

/*
 * What the AI calls cost (M36). Prices are US dollars per million tokens
 * (input, output) as of 2026-11; cache reads cost 0.1x the input price and
 * cache writes 1.25x. Estimates, for the daily budget and cost reports; the
 * Anthropic console has the real bill.
 */

export const MODEL_PRICES: Record<string, { input: number; output: number }> = {
  'claude-opus-5-5': { input: 4, output: 20 },
  'claude-sonnet-5-5': { input: 2, output: 10 },
  'claude-haiku-5-5': { input: 0.1, output: 0.5 },
}

/** Models that are not in the table are priced like the dearest one */
const UNKNOWN_MODEL_PRICE = MODEL_PRICES['claude-opus-5-5']

const CACHE_READ_FACTOR = 0.1
const CACHE_WRITE_FACTOR = 1.25

export function estimateCostUsd(model: string, usage: TokenUsage): number {
  if (model === 'fake') return 0
  const key = Object.keys(MODEL_PRICES).find((k) => model.startsWith(k))
  const price = key ? MODEL_PRICES[key] : UNKNOWN_MODEL_PRICE
  return (
    (usage.inputTokens * price.input +
      usage.outputTokens * price.output +
      usage.cacheReadTokens * price.input * CACHE_READ_FACTOR +
      usage.cacheWriteTokens * price.input * CACHE_WRITE_FACTOR) /
    1_000_000
  )
}

/** UTC date, YYYY-MM-DD */
export function dayOf(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10)
}

export async function recordUsage(
  db: Database,
  model: string,
  usage: TokenUsage,
  now = Date.now(),
): Promise<number> {
  const costUsd = estimateCostUsd(model, usage)
  await db
    .insertInto('ai_usage')
    .values({
      day: dayOf(now),
      model,
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      cacheReadTokens: usage.cacheReadTokens,
      cacheWriteTokens: usage.cacheWriteTokens,
      costUsd,
      createdAt: new Date(now).toISOString(),
    })
    .execute()
  return costUsd
}

/** The estimated cost of the day's AI calls (day: YYYY-MM-DD, UTC) */
export async function costOfDay(db: Database, day: string): Promise<number> {
  const row = await db
    .selectFrom('ai_usage')
    .select((eb) => eb.fn.sum<number | null>('costUsd').as('total'))
    .where('day', '=', day)
    .executeTakeFirst()
  return Number(row?.total ?? 0)
}
