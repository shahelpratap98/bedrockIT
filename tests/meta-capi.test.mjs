// node --test tests/   (Node 22.18+ strips the TypeScript types itself)
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import {
  buildLeadEvent,
  normaliseEmail,
  normalisePhone,
  readCookie,
  sendLeadEvent,
  sha256,
  validEventId,
} from '../api/_lib/meta-capi.ts'

const hex = (value) => createHash('sha256').update(value).digest('hex')

function request(headers = {}) {
  return new Request('https://www.bedrock-it.co.nz/api/contact', { method: 'POST', headers })
}

test('sha256 matches Node crypto', async () => {
  assert.equal(await sha256('jordan@example.co.nz'), hex('jordan@example.co.nz'))
})

test('emails are trimmed and lower-cased before hashing', () => {
  assert.equal(normaliseEmail('  Jordan.Ellis@Example.CO.NZ '), 'jordan.ellis@example.co.nz')
})

test('NZ phone numbers become 64… digits', () => {
  assert.equal(normalisePhone('021 123 4567'), '64211234567')
  assert.equal(normalisePhone('(09) 555-0123'), '6495550123')
  assert.equal(normalisePhone('+64 21 123 4567'), '64211234567')
  assert.equal(normalisePhone('0064 21 123 4567'), '64211234567')
  assert.equal(normalisePhone('+61 412 345 678'), '61412345678')
  assert.equal(normalisePhone('21 123 4567'), '64211234567')
  assert.equal(normalisePhone(''), '')
  assert.equal(normalisePhone('123'), '')
})

test('cookies are read by exact name', () => {
  const header = '_fbp=fb.1.1700000000000.123456; x_fbp=nope; _fbc=fb.1.1700000000000.AbC%3D'
  assert.equal(readCookie(header, '_fbp'), 'fb.1.1700000000000.123456')
  assert.equal(readCookie(header, '_fbc'), 'fb.1.1700000000000.AbC=')
  assert.equal(readCookie(header, 'missing'), '')
  assert.equal(readCookie(null, '_fbp'), '')
})

test('only UUID-like event ids are accepted', () => {
  assert.equal(validEventId('3f2b8c1e-9d4a-4c55-8e1f-2a7b6c9d0e11'), '3f2b8c1e-9d4a-4c55-8e1f-2a7b6c9d0e11')
  assert.equal(validEventId('<script>'), '')
  assert.equal(validEventId(42), '')
  assert.equal(validEventId(undefined), '')
})

test('Lead event hashes PII and passes identifiers through', async () => {
  const event = await buildLeadEvent({
    request: request({
      'x-forwarded-for': '203.0.113.7, 10.0.0.1',
      'user-agent': 'Mozilla/5.0 Test',
      'x-vercel-ip-country': 'NZ',
      cookie: '_fbp=fb.1.1700000000000.98765; _fbc=fb.1.1700000000000.CLICK',
      referer: 'https://www.bedrock-it.co.nz/services/websites?utm_source=fb#form',
    }),
    eventId: 'abc12345-0000',
    email: ' Jordan@Example.co.nz ',
    phone: '021 123 4567',
    fbclid: 'IGNORED_BECAUSE_COOKIE',
    eventTime: 1796300000,
  })

  assert.deepEqual(event, {
    event_name: 'Lead',
    event_time: 1796300000,
    event_id: 'abc12345-0000',
    action_source: 'website',
    event_source_url: 'https://www.bedrock-it.co.nz/services/websites?utm_source=fb',
    user_data: {
      em: [hex('jordan@example.co.nz')],
      ph: [hex('64211234567')],
      country: [hex('nz')],
      client_ip_address: '203.0.113.7',
      client_user_agent: 'Mozilla/5.0 Test',
      fbp: 'fb.1.1700000000000.98765',
      fbc: 'fb.1.1700000000000.CLICK',
    },
  })
  // Nothing readable leaks into the payload.
  assert.ok(!JSON.stringify(event).includes('Jordan@'))
  assert.ok(!JSON.stringify(event).includes('021'))
})

test('fbc is rebuilt from the landing fbclid when the cookie is missing', async () => {
  const event = await buildLeadEvent({
    request: request(),
    eventId: 'abc12345-0000',
    email: 'a@b.co',
    phone: '',
    fbclid: 'IwAR0xyz',
    eventTime: 1796300000,
  })
  assert.equal(event.user_data.fbc, 'fb.1.1796300000000.IwAR0xyz')
  assert.equal(event.user_data.ph, undefined)
  assert.equal(event.event_source_url, 'https://www.bedrock-it.co.nz/contact')
})

test('a foreign referer is not reported as the source page', async () => {
  const event = await buildLeadEvent({
    request: request({ referer: 'https://evil.example/bedrock-it.co.nz/' }),
    eventId: 'abc12345-0000',
    email: 'a@b.co',
    phone: '',
    fbclid: '',
  })
  assert.equal(event.event_source_url, 'https://www.bedrock-it.co.nz/contact')
})

test('sendLeadEvent posts to the pixel with the token in the body', async (t) => {
  const calls = []
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body) })
    return new Response('{"events_received":1}', { status: 200 })
  })
  process.env.META_CAPI_TOKEN = 'TEST_TOKEN'
  process.env.META_TEST_EVENT_CODE = 'TEST123'
  t.after(() => {
    delete process.env.META_CAPI_TOKEN
    delete process.env.META_TEST_EVENT_CODE
  })

  await sendLeadEvent({ request: request(), eventId: 'abc12345-0000', email: 'a@b.co', phone: '', fbclid: '' })

  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, 'https://graph.facebook.com/v25.0/1340904901132804/events')
  assert.ok(!calls[0].url.includes('TEST_TOKEN'))
  assert.equal(calls[0].body.access_token, 'TEST_TOKEN')
  assert.equal(calls[0].body.test_event_code, 'TEST123')
  assert.equal(calls[0].body.data[0].event_name, 'Lead')
})

test('nothing is sent without a token or an event id', async (t) => {
  const fetchMock = t.mock.method(globalThis, 'fetch', async () => new Response('{}'))
  delete process.env.META_CAPI_TOKEN
  await sendLeadEvent({ request: request(), eventId: 'abc12345-0000', email: 'a@b.co', phone: '', fbclid: '' })
  process.env.META_CAPI_TOKEN = 'TEST_TOKEN'
  t.after(() => delete process.env.META_CAPI_TOKEN)
  await sendLeadEvent({ request: request(), eventId: '', email: 'a@b.co', phone: '', fbclid: '' })
  assert.equal(fetchMock.mock.callCount(), 0)
})

test('a Meta error is logged, never thrown', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => new Response('{"error":{"message":"Invalid OAuth"}}', { status: 400 }))
  const errors = t.mock.method(console, 'error', () => {})
  process.env.META_CAPI_TOKEN = 'TEST_TOKEN'
  t.after(() => delete process.env.META_CAPI_TOKEN)
  await sendLeadEvent({ request: request(), eventId: 'abc12345-0000', email: 'a@b.co', phone: '', fbclid: '' })
  assert.equal(errors.mock.callCount(), 1)

  t.mock.method(globalThis, 'fetch', async () => {
    throw new Error('network down')
  })
  await sendLeadEvent({ request: request(), eventId: 'abc12345-0000', email: 'a@b.co', phone: '', fbclid: '' })
  assert.equal(errors.mock.callCount(), 2)
})
