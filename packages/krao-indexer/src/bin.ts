#!/usr/bin/env node
import { brandDid, brandHost, brandUrl } from '@krao/brand'
import { alertSenderFromEnv } from './ai/alert.js'
import { aiProviderFromEnv, createTagClassifier } from './ai/classifier.js'
import { KraoIndexer } from './index.js'

// Signs gated media URLs: a random secret would break them on every restart
// and between instances
if ((process.env.KRAO_GATE_MEDIA_SECRET ?? '').length < 32) {
  throw new Error('KRAO_GATE_MEDIA_SECRET is required (at least 32 characters)')
}

const numberEnv = (name: string) =>
  process.env[name] ? Number(process.env[name]) : undefined

const indexer = await KraoIndexer.create({
  // Rehearsals and dev only: identity lookups to private hosts over http
  insecureFetch: process.env.KRAO_INSECURE_FETCH === 'true',
  port: Number(process.env.KRAO_INDEXER_PORT ?? 2589),
  dbLocation: process.env.KRAO_INDEXER_DB ?? 'krao-indexer.sqlite',
  // Krao is its own network: index Krao's PDS, not the whole Bluesky relay
  firehoseUrl: process.env.KRAO_FIREHOSE_URL ?? `wss://${brandHost('pds')}`,
  plcUrl: process.env.KRAO_PLC_URL ?? 'https://plc.directory',
  rpcUrls: process.env.KRAO_RPC_URLS
    ? (JSON.parse(process.env.KRAO_RPC_URLS) as Record<string, string>)
    : { 'eip155:8453': 'https://mainnet.base.org' },
  appviewUrl: process.env.KRAO_APPVIEW_URL ?? brandUrl('api'),
  gateDid: process.env.KRAO_GATE_DID ?? brandDid('gate'),
  feedGenDid: process.env.KRAO_FEEDGEN_DID,
  feedPdsUrl: process.env.KRAO_FEED_PDS_URL,
  publicUrl: process.env.KRAO_INDEXER_PUBLIC_URL,
  gateMediaSecret: process.env.KRAO_GATE_MEDIA_SECRET,
  // A private bucket; credentials from AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY
  gateMediaS3: process.env.KRAO_GATE_MEDIA_S3_BUCKET
    ? {
        bucket: process.env.KRAO_GATE_MEDIA_S3_BUCKET,
        region: process.env.KRAO_GATE_MEDIA_S3_REGION,
        endpoint: process.env.KRAO_GATE_MEDIA_S3_ENDPOINT,
        forcePathStyle: process.env.KRAO_GATE_MEDIA_S3_PATH_STYLE === 'true',
      }
    : undefined,
  klipyApiKey: process.env.KRAO_KLIPY_API_KEY,
  webUrl: process.env.KRAO_WEB_URL,
  handleResolverUrl: process.env.KRAO_HANDLE_RESOLVER_URL ?? brandUrl('pds'),
  push: process.env.KRAO_PUSH_URL
    ? {
        url: process.env.KRAO_PUSH_URL,
        token: process.env.KRAO_PUSH_INTERNAL_TOKEN ?? '',
      }
    : undefined,
  // Verified communities and polls ask the rewards service (phone or KYC);
  // first wallets and first posts are reported to it
  rewards: process.env.KRAO_REWARDS_URL
    ? {
        url: process.env.KRAO_REWARDS_URL,
        token: process.env.KRAO_REWARDS_INTERNAL_TOKEN ?? '',
      }
    : undefined,
  // Ethereum mainnet, for verified ENS names (Basenames need only Base)
  ensRpcUrl: process.env.KRAO_ENS_RPC_URL || undefined,
  // Moderators (accounts, or Ozone's service DID) who may read gated content
  gateModeratorDids: (process.env.KRAO_GATE_MODERATOR_DIDS ?? '')
    .split(',')
    .map((did) => did.trim())
    .filter(Boolean),
  gateModerationAccess: process.env.KRAO_GATE_MODERATION_ACCESS !== 'false',
  // eg MetaMask's https://raw.githubusercontent.com/MetaMask/eth-phishing-detect/main/src/config.json
  phishingListUrl: process.env.KRAO_PHISHING_LIST_URL || undefined,
  // Accounts that may add and remove unsafe domains (and catalog tokens)
  safetyAdminDids: (process.env.KRAO_SAFETY_ADMIN_DIDS ?? '')
    .split(',')
    .map((did) => did.trim())
    .filter(Boolean),
  // Impersonation checks (M35): verifications by these accounts count, and
  // suspects are labeled and reported in Krao's Ozone (admin password)
  trustedVerifierDids: (process.env.KRAO_TRUSTED_VERIFIER_DIDS ?? '')
    .split(',')
    .map((did) => did.trim())
    .filter(Boolean),
  ozone:
    process.env.KRAO_OZONE_URL && process.env.KRAO_OZONE_ADMIN_PASSWORD
      ? {
          url: process.env.KRAO_OZONE_URL,
          adminPassword: process.env.KRAO_OZONE_ADMIN_PASSWORD,
        }
      : undefined,
  // Token prices: Uniswap v3 pools on Base, read through KRAO_RPC_URLS
  tokens: {
    factory: process.env.KRAO_UNISWAP_V3_FACTORY || undefined,
    sampleIntervalMs: process.env.KRAO_TOKEN_PRICE_INTERVAL_MS
      ? Number(process.env.KRAO_TOKEN_PRICE_INTERVAL_MS)
      : undefined,
  },
  // "Holders of $X" feeds: the US dollar value a holder's wallets must hold
  holderFeed: {
    minUsd: process.env.KRAO_HOLDER_FEED_MIN_USD
      ? Number(process.env.KRAO_HOLDER_FEED_MIN_USD)
      : undefined,
  },
  // Official accounts whose holders-<symbol> feeds token pages link to
  officialFeedDids: (process.env.KRAO_OFFICIAL_FEED_DIDS ?? '')
    .split(',')
    .map((did) => did.trim())
    .filter(Boolean),
  // Service and moderator accounts never suggested to follow
  unsuggestedDids: (process.env.KRAO_UNSUGGESTED_DIDS ?? '')
    .split(',')
    .map((did) => did.trim())
    .filter(Boolean),
  // AI hashtag categories (M36): KRAO_AI_PROVIDER = anthropic | fake | off
  ai: {
    classifier: createTagClassifier(aiProviderFromEnv(process.env)),
    intervalMs: numberEnv('KRAO_AI_TAG_INTERVAL_MS'),
    trendingTop: numberEnv('KRAO_AI_TAG_TRENDING_TOP'),
    minPosts: numberEnv('KRAO_AI_TAG_MIN_POSTS'),
    dailyBudgetUsd: numberEnv('KRAO_AI_DAILY_BUDGET_USD'),
    spamMinConfidence: numberEnv('KRAO_AI_SPAM_MIN_CONFIDENCE'),
    alert: alertSenderFromEnv(process.env),
  },
  // Development only: Mini Apps served from http://localhost
  devMode: process.env.KRAO_DEV_MODE === 'true',
  // Krao's PDS (Mini App icons); default: KRAO_FIREHOSE_URL as http
  pdsUrl: process.env.KRAO_PDS_URL || undefined,
  // Transaction previews: more known contracts, trusted EIP-7702 delegates
  knownContracts: (process.env.KRAO_KNOWN_CONTRACTS ?? '')
    .split(',')
    .map((a) => a.trim())
    .filter(Boolean),
  knownDelegates: (process.env.KRAO_KNOWN_7702_DELEGATES ?? '')
    .split(',')
    .map((a) => a.trim())
    .filter(Boolean),
})
await indexer.start()
console.log(`Krao indexer listening on ${indexer.url}`)

const shutdown = async () => {
  await indexer.destroy()
  process.exit(0)
}
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
