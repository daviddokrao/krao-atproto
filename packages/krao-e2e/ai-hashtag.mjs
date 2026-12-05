// AI hashtag categories (M36): the dev-env classifies hashtags with the fake
// classifier (KRAO_AI_PROVIDER=fake, a round every 3 seconds; categories come
// from keywords in the tag, see FAKE_KEYWORDS in the indexer's ai/classifier).
// Posts with tags get a category, trending hides spam, getTagsByCategory
// lists by category, and safety admins override the AI (and are logged).
// Needs the dev-env and the seed script's data.
import {
  ACCOUNTS,
  APPVIEW,
  GATE_DID,
  INDEXER,
  checker,
  createRecord,
  deleteRecord,
  login,
  rewardsCall,
  serviceAuth,
  sleep,
  xrpc,
} from './lib.mjs'

const { check, done } = checker()
const krao = await login(ACCOUNTS.krao)
const minh = await login(ACCOUNTS.minh)
const admin = await login(ACCOUNTS.rewardsAdmin, { phone: false })

// Digits only, so that no keyword of the fake classifier hides in the name
const n = Date.now()
const tags = {
  defi: `defi${n}`,
  nft: `nft${n}`,
  sports: `bongda${n}`,
  spam: `scamcoin${n}`,
  other: `mystery${n}`,
}

/** A post whose text ends with `#tag`, with the matching tag facet */
function tagPost(tag) {
  const prefix = 'Bài thử phân loại '
  const text = `${prefix}#${tag}`
  return {
    text,
    facets: [
      {
        index: {
          byteStart: Buffer.byteLength(prefix),
          byteEnd: Buffer.byteLength(text),
        },
        features: [{ $type: 'app.bsky.richtext.facet#tag', tag }],
      },
    ],
    createdAt: new Date().toISOString(),
  }
}

const posts = []
for (const tag of Object.values(tags)) {
  posts.push(
    (await createRecord(krao, 'app.bsky.feed.post', tagPost(tag))).data,
    (await createRecord(minh, 'app.bsky.feed.post', tagPost(tag))).data,
  )
}

const byCategory = (category) =>
  xrpc(INDEXER, 'net.krao.discovery.getTagsByCategory', {
    query: { category, limit: 100 },
  })
const listed = async (category, tag) =>
  (await byCategory(category)).data.tags?.find((t) => t.tag === tag)
const trending = async () =>
  (
    await xrpc(APPVIEW, 'app.bsky.unspecced.getTrendingTopics', {
      query: { limit: 25 },
    })
  ).data.topics?.map((t) => t.topic) ?? []
async function waitFor(fn, ms = 60_000, every = 1_500) {
  const until = Date.now() + ms
  for (;;) {
    const value = await fn().catch(() => undefined)
    if (value || Date.now() > until) return value
    await sleep(every)
  }
}
async function adminCall(session, method, { body, query } = {}) {
  const token = await serviceAuth(session, method, GATE_DID)
  return xrpc(INDEXER, method, { token, body, query })
}
const setCategory = (tag, category, as = admin) =>
  adminCall(as, 'net.krao.safety.admin.setTagCategory', {
    body: category ? { tag, category } : { tag },
  })

// The AI sorts the hashtags
// -------------------------

const categories = await xrpc(INDEXER, 'net.krao.discovery.getTagCategories')
const news = categories.data.categories?.find((c) => c.id === 'news')
check(
  'the categories come with Vietnamese and English names',
  categories.ok &&
    news?.vi === 'Tin tức' &&
    news.en === 'News' &&
    categories.data.categories.length === 11,
  JSON.stringify(categories.data).slice(0, 200),
)
check(
  'spam is a category that is never listed',
  categories.data.categories?.find((c) => c.id === 'spam')?.listable === false,
)

check(
  'a hashtag in posts gets a category: DeFi',
  await waitFor(() => listed('defi', tags.defi)),
  'not listed within 60 s',
)
const defiTag = await listed('defi', tags.defi)
check('...with the number of posts this week', defiTag?.postCount === 2)
check(
  '...NFT and sports too',
  (await waitFor(() => listed('nft', tags.nft))) &&
    (await waitFor(() => listed('sports', tags.sports))),
)
check(
  'a hashtag the model finds no category for is "other"',
  await waitFor(() => listed('other', tags.other)),
)
const unknown = await byCategory('finance')
check(
  'an unknown category is refused',
  unknown.status === 400 && unknown.data.error === 'UnknownCategory',
  JSON.stringify(unknown.data),
)

// Spam is hidden
// --------------

const topics = await trending()
check(
  'trending shows the hashtags that are not spam',
  topics.includes(`#${tags.defi}`) && topics.includes(`#${tags.other}`),
  JSON.stringify(topics.slice(0, 5)),
)
check(
  'trending hides a spam hashtag',
  !topics.includes(`#${tags.spam}`),
  JSON.stringify(topics.slice(0, 5)),
)
const spamList = await byCategory('spam')
check(
  'spam is never listed by category',
  spamList.ok && spamList.data.tags?.length === 0,
  JSON.stringify(spamList.data),
)
check(
  'the spam hashtag is in no other category either',
  !(
    await Promise.all(
      ['crypto', 'defi', 'nft', 'news', 'other'].map((c) =>
        listed(c, tags.spam),
      ),
    )
  ).some(Boolean),
)

// Admins win
// ----------

const denied = await setCategory(tags.other, 'news', krao)
check('only safety admins set a category', denied.status === 403, denied.status)
const anon = await xrpc(INDEXER, 'net.krao.safety.admin.listTagCategories')
check('...or list them', anon.status === 401, anon.status)

const set = await setCategory(`#${tags.other.toUpperCase()}`, 'news')
check(
  'an admin sets a category (tag normalized)',
  set.ok &&
    set.data.tag === tags.other &&
    set.data.view?.category === 'news' &&
    set.data.view.source === 'admin',
  JSON.stringify(set.data),
)
check(
  'it is listed in the new category, and not the old one',
  (await listed('news', tags.other)) && !(await listed('other', tags.other)),
)
const badCategory = await setCategory(tags.other, 'finance')
check(
  'an unknown category is refused for admins too',
  badCategory.status === 400 && badCategory.data.error === 'UnknownCategory',
  JSON.stringify(badCategory.data),
)

// An admin can also rescue a hashtag from spam, and call one spam
await setCategory(tags.spam, 'crypto')
check(
  'an admin brings a hashtag back from spam',
  (await waitFor(async () => (await trending()).includes(`#${tags.spam}`))) &&
    (await listed('crypto', tags.spam)),
)
await setCategory(tags.nft, 'spam')
check(
  'an admin hides a hashtag as spam',
  await waitFor(async () => !(await trending()).includes(`#${tags.nft}`)),
)
check('...and it is no longer listed as NFT', !(await listed('nft', tags.nft)))

// The AI keeps its hands off: wait for two more rounds
await sleep(8_000)
const listing = await adminCall(
  admin,
  'net.krao.safety.admin.listTagCategories',
  {
    query: { source: 'admin', query: String(n), limit: 100 },
  },
)
const adminRows = Object.fromEntries(
  (listing.data.tags ?? []).map((t) => [t.tag, t.category]),
)
check(
  'the AI does not change admin categories',
  adminRows[tags.other] === 'news' &&
    adminRows[tags.spam] === 'crypto' &&
    adminRows[tags.nft] === 'spam',
  JSON.stringify(adminRows),
)
const aiRows = await adminCall(
  admin,
  'net.krao.safety.admin.listTagCategories',
  {
    query: { source: 'ai', query: String(n), limit: 100 },
  },
)
check(
  'AI categories are listed with their model and confidence',
  aiRows.data.tags?.some(
    (t) =>
      t.tag === tags.defi &&
      t.category === 'defi' &&
      t.source === 'ai' &&
      t.model === 'fake' &&
      t.confidence === 90,
  ),
  JSON.stringify(aiRows.data.tags),
)

// Clearing hands the hashtag back to the AI
const cleared = await setCategory(tags.nft)
check('an admin clears a category', cleared.ok && !cleared.data.view)
check(
  'the AI classifies the hashtag again',
  await waitFor(() => listed('nft', tags.nft)),
  'not listed within 60 s',
)

const log = await rewardsCall(admin, 'net.krao.admin.getAuditLog', {
  query: { service: 'indexer', limit: 100 },
})
const entries = (log.data.entries ?? []).filter((e) =>
  e.action.startsWith('tag.category.'),
)
check(
  'category changes are in the shared admin log',
  entries.some(
    (e) => e.action === 'tag.category.set' && e.subject === tags.other,
  ) &&
    entries.some(
      (e) => e.action === 'tag.category.clear' && e.subject === tags.nft,
    ),
  JSON.stringify(entries.slice(0, 3)),
)

for (const post of posts) {
  await deleteRecord(post.uri.includes(krao.did) ? krao : minh, post.uri)
}
done()
