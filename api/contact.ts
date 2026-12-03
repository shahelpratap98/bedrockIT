/**
 * Contact form endpoint — a Vercel Edge Function. Its only npm import is
 * @vercel/functions (waitUntil), which the CRM notify route already uses.
 *
 * Environment variables (set in Vercel → Settings → Environment Variables):
 *   RESEND_API_KEY   required. Without it the endpoint reports 501 and the
 *                    form falls back to opening the visitor's mail client.
 *   CONTACT_TO       optional. Where enquiries go. Defaults to the address below.
 *   CONTACT_FROM     optional. Must be on a domain verified in Resend. The
 *                    default sends from the verified bedrock-it.co.nz domain.
 *   META_CAPI_TOKEN, META_TEST_EVENT_CODE — see _lib/meta-capi.ts.
 *
 * Neither optional variable is set in Vercel, so the defaults below are what
 * production actually uses. Change them here, not in the dashboard.
 */
import { waitUntil } from '@vercel/functions'
import { sendLeadEvent, validEventId } from './_lib/meta-capi.js'

export const config = { runtime: 'edge' }

declare const process: { env: Record<string, string | undefined> }

const DEFAULT_TO = 'info@bedrock-it.co.nz'
// A distinct sending address rather than info@ itself: mail addressed from a
// mailbox to that same mailbox arrives at Microsoft 365 from an outside IP and
// is the shape its anti-spoofing rules are most suspicious of. website@ needs
// no mailbox of its own — replies are steered by reply_to below.
const DEFAULT_FROM = 'BedRock IT Website <website@bedrock-it.co.nz>'

const LIMITS = { name: 120, company: 160, email: 200, phone: 60, service: 80, message: 5000, tag: 300 }

// Where the visitor came from (src/config/attribution.ts). Optional.
const ATTRIBUTION = [
  ['utm_source', 'Came from'],
  ['utm_medium', 'Medium'],
  ['utm_campaign', 'Campaign'],
  ['utm_term', 'Keyword'],
  ['landing_page', 'Landing page'],
  ['referrer', 'Referrer'],
  ['gclid', 'Google click ID'],
  ['fbclid', 'Meta click ID'],
] as const

/** UTF-8 safe base64, for a header that may carry a macron or an emoji. */
function base64(text: string) {
  let binary = ''
  for (const byte of new TextEncoder().encode(text)) binary += String.fromCharCode(byte)
  return btoa(binary)
}

interface Payload {
  name?: string
  company?: string
  email?: string
  phone?: string
  service?: string
  /** Legacy field name for service, sent by cached older builds. */
  size?: string
  message?: string
  /** Honeypot — real people never see this field, so anything in it is a bot. */
  website?: string
  utm_source?: string
  utm_medium?: string
  utm_campaign?: string
  utm_term?: string
  landing_page?: string
  referrer?: string
  gclid?: string
  fbclid?: string
  /** Shared with the browser pixel's Lead event so Meta counts the pair once. */
  event_id?: string
}

function json(body: unknown, status: number) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

function clean(value: unknown, max: number): string {
  return typeof value === 'string' ? value.trim().slice(0, max) : ''
}

function escapeHtml(value: string) {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

export default async function handler(req: Request): Promise<Response> {
  // GET /api/contact?check=1 — reports whether the mail key is present, so the
  // setup can be confirmed without sending a real enquiry. Booleans only.
  if (req.method === 'GET' && new URL(req.url).searchParams.has('check')) {
    return json(
      {
        configured: Boolean(process.env.RESEND_API_KEY),
        customFrom: Boolean(process.env.CONTACT_FROM),
        customTo: Boolean(process.env.CONTACT_TO),
        metaCapi: Boolean(process.env.META_CAPI_TOKEN),
        metaTestMode: Boolean(process.env.META_TEST_EVENT_CODE),
      },
      200,
    )
  }

  if (req.method !== 'POST') return json({ error: 'Method not allowed' }, 405)

  let payload: Payload
  try {
    payload = (await req.json()) as Payload
  } catch {
    return json({ error: 'Expected JSON' }, 400)
  }

  // Silently accept bot submissions so they get no signal to adapt.
  if (clean(payload.website, 200)) return json({ ok: true }, 200)

  const name = clean(payload.name, LIMITS.name)
  const email = clean(payload.email, LIMITS.email)
  const message = clean(payload.message, LIMITS.message)
  const company = clean(payload.company, LIMITS.company)
  const phone = clean(payload.phone, LIMITS.phone)
  const service = clean(payload.service, LIMITS.service) || clean(payload.size, LIMITS.service)

  const missing = [!name && 'name', !email && 'email', !message && 'message'].filter(Boolean)
  if (missing.length) return json({ error: `Missing: ${missing.join(', ')}` }, 400)
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return json({ error: 'Invalid email' }, 400)

  const apiKey = process.env.RESEND_API_KEY
  if (!apiKey) {
    // Not configured yet — tell the client so it can fall back to mailto.
    return json({ error: 'not_configured' }, 501)
  }

  const source = Object.fromEntries(
    ATTRIBUTION.map(([key]) => [key, clean(payload[key], LIMITS.tag)]).filter(([, value]) => value),
  ) as Record<string, string>

  const rows: Array<[string, string]> = [
    ['Name', name],
    ['Company', company || '—'],
    ['Email', email],
    ['Phone', phone || '—'],
    ['Service', service || '—'],
    ...ATTRIBUTION.filter(([key]) => source[key]).map(([key, label]): [string, string] => [label, source[key]]),
  ]

  // The CRM reads this rather than parsing the email body, which Outlook may
  // reflow. The message itself stays in the body.
  const leadHeader = base64(JSON.stringify({ v: 1, name, company, email, phone, service, ...source }))

  const text = [...rows.map(([k, v]) => `${k}: ${v}`), '', message].join('\n')
  const html = [
    '<table cellpadding="6" style="font-family:sans-serif;font-size:14px">',
    ...rows.map(
      ([k, v]) =>
        `<tr><td style="color:#666">${k}</td><td><strong>${escapeHtml(v)}</strong></td></tr>`,
    ),
    '</table>',
    `<p style="font-family:sans-serif;font-size:14px;white-space:pre-wrap">${escapeHtml(
      message,
    )}</p>`,
  ].join('')

  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      authorization: `Bearer ${apiKey}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      from: process.env.CONTACT_FROM || DEFAULT_FROM,
      to: [process.env.CONTACT_TO || DEFAULT_TO],
      // So hitting reply in your inbox replies to the enquirer, not to Resend.
      reply_to: email,
      subject: `Website enquiry — ${name}${company ? ` (${company})` : ''}`,
      headers: { 'X-BedRock-Lead': leadHeader },
      text,
      html,
    }),
  })

  if (!res.ok) {
    const detail = await res.text()
    console.error('Resend rejected the send:', res.status, detail)
    return json({ error: 'send_failed' }, 502)
  }

  // Only a delivered enquiry counts as a Lead. Sent after the response, so a
  // slow or failing Meta API never delays or breaks the form.
  waitUntil(
    sendLeadEvent({
      request: req,
      eventId: validEventId(payload.event_id),
      email,
      phone,
      fbclid: source.fbclid ?? '',
    }),
  )

  return json({ ok: true }, 200)
}
