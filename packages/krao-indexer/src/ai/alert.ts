/*
 * Alerts to KRAO_ALERT_WEBHOOK_URL, the webhook Krao's monitor uses
 * (services/krao/monitor): generic JSON, or a Telegram message with
 * KRAO_ALERT_FORMAT=telegram and KRAO_ALERT_TELEGRAM_CHAT_ID.
 */

export type AlertSender = (text: string) => Promise<void>

export function alertSenderFromEnv(
  env: NodeJS.ProcessEnv,
  fetchFn: typeof fetch = fetch,
): AlertSender | undefined {
  const url = env.KRAO_ALERT_WEBHOOK_URL
  if (!url) return undefined
  const domain = env.KRAO_DOMAIN || 'krao'
  const telegram = env.KRAO_ALERT_FORMAT === 'telegram'
  return async (text) => {
    const message = `[${domain}] Krao indexer\n${text}`
    const body = telegram
      ? {
          chat_id: env.KRAO_ALERT_TELEGRAM_CHAT_ID,
          text: message,
          disable_web_page_preview: true,
        }
      : { source: 'krao-indexer', domain, text: message }
    const res = await fetchFn(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    })
    if (!res.ok) throw new Error(`alert webhook: HTTP ${res.status}`)
  }
}
