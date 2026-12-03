/**
 * Meta Conversions API: reports a completed enquiry to Meta from the server,
 * alongside the browser pixel's Lead event. Ad blockers and Safari's tracking
 * protection stop many browser events; this one still arrives.
 *
 * The browser and the server send the same event_id, and Meta counts the pair
 * once. Matching data (email, phone, country) is SHA-256 hashed here, before it
 * leaves our server, as Meta requires. The message, name and company are never
 * sent.
 *
 * Environment variables (Vercel → Settings → Environment Variables, Production):
 *   META_CAPI_TOKEN        required. Events Manager → BedRock IT dataset →
 *                          Settings → Conversions API → Generate access token.
 *                          Without it nothing is sent and the form works as before.
 *   META_TEST_EVENT_CODE   optional. Events Manager → Test events code (TEST…).
 *                          While set, events show under Test events and are NOT
 *                          counted for ads. Remove it after testing.
 *
 * Works in both the Edge and Node runtimes (Web Crypto, fetch).
 */

declare const process: { env: Record<string, string | undefined> }

/** The "BedRock IT" dataset in ad account 10201464448072643. Same ID as the browser pixel. */
export const META_PIXEL_ID = '1340904901132804'

/** Graph API v25.0 is supported until 29 July 2028. */
const GRAPH_VERSION = 'v25.0'

const SITE = 'https://www.bedrock-it.co.nz'

export async function sha256(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('')
}

export function normaliseEmail(email: string): string {
  return email.trim().toLowerCase()
}

/**
 * Digits with the country code and no "+", as Meta expects. Numbers typed the
 * local way are assumed to be NZ: "021 123 4567" becomes "64211234567".
 * Returns '' for anything too short or too long to be a real number.
 */
export function normalisePhone(phone: string): string {
  const trimmed = phone.trim()
  let digits = trimmed.replace(/\D/g, '')
  if (trimmed.startsWith('+')) {
    // Already international.
  } else if (digits.startsWith('00')) {
    digits = digits.slice(2)
  } else if (digits.startsWith('0')) {
    digits = '64' + digits.slice(1)
  } else if (!digits.startsWith('64')) {
    digits = '64' + digits
  }
  return digits.length >= 8 && digits.length <= 15 ? digits : ''
}

export function readCookie(header: string | null, name: string): string {
  if (!header) return ''
  for (const part of header.split(';')) {
    const [key, ...rest] = part.trim().split('=')
    if (key === name) {
      try {
        return decodeURIComponent(rest.join('='))
      } catch {
        return rest.join('=')
      }
    }
  }
  return ''
}

/** The browser makes this with crypto.randomUUID(); refuse anything else. */
export function validEventId(value: unknown): string {
  return typeof value === 'string' && /^[A-Za-z0-9-]{8,64}$/.test(value) ? value : ''
}

export interface LeadInput {
  request: Request
  eventId: string
  email: string
  phone: string
  /** Meta click ID captured from the landing URL, used if the _fbc cookie is missing. */
  fbclid: string
  /** Seconds since the epoch. Defaults to now. */
  eventTime?: number
}

export async function buildLeadEvent(input: LeadInput): Promise<Record<string, unknown>> {
  const { request } = input
  const headers = request.headers
  const now = input.eventTime ?? Math.floor(Date.now() / 1000)

  const email = normaliseEmail(input.email)
  const phone = normalisePhone(input.phone)
  const country = (headers.get('x-vercel-ip-country') ?? '').trim().toLowerCase()
  const ip = (headers.get('x-forwarded-for') ?? '').split(',')[0].trim()
  const userAgent = headers.get('user-agent') ?? ''

  const cookies = headers.get('cookie')
  const fbp = readCookie(cookies, '_fbp')
  let fbc = readCookie(cookies, '_fbc')
  if (!fbc && input.fbclid) fbc = `fb.1.${now * 1000}.${input.fbclid}`

  const userData: Record<string, unknown> = {}
  if (email) userData.em = [await sha256(email)]
  if (phone) userData.ph = [await sha256(phone)]
  if (/^[a-z]{2}$/.test(country)) userData.country = [await sha256(country)]
  if (ip) userData.client_ip_address = ip
  if (userAgent) userData.client_user_agent = userAgent
  if (fbp) userData.fbp = fbp
  if (fbc) userData.fbc = fbc

  // The page the form was on. Only our own pages are reported.
  const referer = headers.get('referer') ?? ''
  const sourceUrl = /^https:\/\/(www\.)?bedrock-it\.co\.nz\//.test(referer) ? referer.split('#')[0] : SITE + '/contact'

  return {
    event_name: 'Lead',
    event_time: now,
    event_id: input.eventId,
    action_source: 'website',
    event_source_url: sourceUrl,
    user_data: userData,
  }
}

/** Sends the Lead event. Never throws: a Meta outage must not affect the enquiry. */
export async function sendLeadEvent(input: LeadInput): Promise<void> {
  const token = process.env.META_CAPI_TOKEN
  if (!token || !input.eventId) return

  try {
    const body: Record<string, unknown> = {
      data: [await buildLeadEvent(input)],
      // In the body rather than the URL, so it never lands in a request log.
      access_token: token,
    }
    const testCode = process.env.META_TEST_EVENT_CODE
    if (testCode) body.test_event_code = testCode

    const res = await fetch(`https://graph.facebook.com/${GRAPH_VERSION}/${META_PIXEL_ID}/events`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(8000),
    })
    if (!res.ok) console.error('Meta CAPI rejected the Lead event:', res.status, await res.text())
  } catch (error) {
    console.error('Meta CAPI request failed:', error)
  }
}
