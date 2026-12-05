import categoryList from './tag-categories.json' with { type: 'json' }

/*
 * Hashtag categories (M36). The list is data (tag-categories.json): ids are
 * stored and served, `vi` and `en` are the names apps show, `hint` helps the
 * AI model choose (never shown).
 */

export type TagCategory = {
  id: string
  vi: string
  en: string
  hint: string
}

export const TAG_CATEGORIES: readonly TagCategory[] = categoryList

export const CATEGORY_IDS: readonly string[] = TAG_CATEGORIES.map((c) => c.id)

/** Hashtags of this category are hidden from trending and never listed */
export const SPAM_CATEGORY = 'spam'

/** The category given to hashtags the model is unsure about */
export const OTHER_CATEGORY = 'other'

export function isCategoryId(value: unknown): value is string {
  return typeof value === 'string' && CATEGORY_IDS.includes(value)
}

/** A hashtag as stored: no #, trimmed, lowercase; null when it is not one */
export function normalizeTag(value: string): string | null {
  const tag = value.trim().replace(/^#/, '').trim().toLowerCase()
  return tag.length > 0 && tag.length <= 64 ? tag : null
}
