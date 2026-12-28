/**
 * Route contract: owner admission first, then method, then endpoint, then
 * payload. The wallet reader, the admitted peer and the clocks are all injected,
 * so this file covers the HTTP surface without a Host process.
 */
import assert from 'node:assert/strict'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { test } from 'node:test'

import type { AccountClientMetadata } from '../src/host/account.ts'
import { apply, handleRequest, type RouteDeps, type RoutePeer } from '../src/host/index.ts'
import type { BalanceState } from '../src/host/wallet.ts'

interface Captured {
  status: number
  headers: Record<string, string>
  body: string
}

function request(method: string, url: string): IncomingMessage {
  return { method, url } as unknown as IncomingMessage
}

function response(): { res: ServerResponse; captured: Captured } {
  const captured: Captured = { status: 0, headers: {}, body: '' }
  const res = {
    get statusCode(): number {
      return captured.status
    },
    set statusCode(value: number) {
      captured.status = value
    },
    setHeader(name: string, value: string): void {
      captured.headers[name.toLowerCase()] = value
    },
    end(chunk?: string): void {
      captured.body = chunk ?? ''
    },
  }
  return { res: res as unknown as ServerResponse, captured }
}

const ready: BalanceState = {
  status: 'ready',
  source: 'api-key',
  wallet: { currency: 'CNY', total: '6.19', granted: '0', toppedUp: '6.19' },
  at: 1_000,
}

const owner: RoutePeer = { principal: { kind: 'owner' } }

function deps(overrides: Partial<RouteDeps> = {}): RouteDeps {
  return {
    wallet: { read: async () => ready },
    now: () => Date.UTC(2026, 9, 26, 2, 0, 0), // Monday 10:00 Beijing
    offsetSeconds: () => 28_800,
    ...overrides,
  }
}

test('a trusted GET returns the state payload', async () => {
  const { res, captured } = response()
  await handleRequest(request('GET', '/wallet-pill/state'), res, deps(), owner)

  assert.equal(captured.status, 200)
  assert.equal(captured.headers['content-type'], 'application/json; charset=utf-8')
  assert.equal(captured.headers['cache-control'], 'no-store')
  const body = JSON.parse(captured.body) as {
    ok: boolean
    value: { balance: BalanceState; pricing: { zone: string } }
  }
  assert.equal(body.ok, true)
  assert.deepEqual(body.value.balance, ready)
  assert.equal(body.value.pricing.zone, 'peak')
})

test('refresh=1 reaches the reader, everything else does not', async () => {
  const seen: boolean[] = []
  const wallet = {
    read: async (input: { force?: boolean }): Promise<BalanceState> => {
      seen.push(input.force === true)
      return ready
    },
  }

  const first = response()
  await handleRequest(
    request('GET', '/wallet-pill/state?refresh=1'),
    first.res,
    deps({ wallet }),
    owner,
  )
  const second = response()
  await handleRequest(request('GET', '/wallet-pill/state'), second.res, deps({ wallet }), owner)

  assert.deepEqual(seen, [true, false])
})

test('browser metadata reaches the wallet reader', async () => {
  const seen: AccountClientMetadata[] = []
  const wallet = {
    read: async (input: { client: AccountClientMetadata }): Promise<BalanceState> => {
      seen.push(input.client)
      return ready
    },
  }

  const first = response()
  await handleRequest(
    request('GET', '/wallet-pill/state?locale=zh-CN&tz=28800&v=1.1.0'),
    first.res,
    deps({ wallet }),
    owner,
  )
  const second = response()
  await handleRequest(request('GET', '/wallet-pill/state'), second.res, deps({ wallet }), owner)

  assert.deepEqual(seen, [
    { version: '1.1.0', locale: 'zh-CN', timezoneOffsetSeconds: 28_800 },
    { version: '0.0.0', locale: 'en-US', timezoneOffsetSeconds: 28_800 },
  ])
})

test('the status probe answers without touching the reader', async () => {
  let reads = 0
  const wallet = {
    read: async (): Promise<BalanceState> => {
      reads += 1
      return ready
    },
  }
  const { res, captured } = response()
  await handleRequest(request('GET', '/wallet-pill/status'), res, deps({ wallet }), owner)

  assert.equal(captured.status, 200)
  assert.equal(reads, 0)
  assert.equal((JSON.parse(captured.body) as { value: { name: string } }).value.name, 'wallet-pill')
})

test('a request without an owner peer is refused before the wallet is read', async () => {
  let reads = 0
  const wallet = {
    read: async (): Promise<BalanceState> => {
      reads += 1
      return ready
    },
  }

  const missing = response()
  await handleRequest(request('GET', '/wallet-pill/state'), missing.res, deps({ wallet }))
  assert.equal(missing.captured.status, 403)
  assert.equal(missing.captured.body, '')

  const foreign = response()
  await handleRequest(request('GET', '/wallet-pill/state'), foreign.res, deps({ wallet }), {
    principal: { kind: 'viewer' },
  })
  assert.equal(foreign.captured.status, 403)
  assert.equal(foreign.captured.body, '')

  assert.equal(reads, 0)
})

test('a non-GET method is refused before the endpoint is read', async () => {
  const { res, captured } = response()
  await handleRequest(request('POST', '/wallet-pill/state'), res, deps(), owner)

  assert.equal(captured.status, 405)
  assert.equal(captured.headers.allow, 'GET')
  assert.equal(captured.body, '')
})

test('an unknown endpoint answers with the error envelope', async () => {
  const { res, captured } = response()
  await handleRequest(request('GET', '/wallet-pill/nope'), res, deps(), owner)

  assert.equal(captured.status, 404)
  const body = JSON.parse(captured.body) as { ok: boolean; error: { code: string } }
  assert.equal(body.ok, false)
  assert.equal(body.error.code, 'wallet/bad-request')
})

test('a reader failure surfaces as 502 without leaking the reason', async () => {
  const { res, captured } = response()
  await handleRequest(
    request('GET', '/wallet-pill/state'),
    res,
    deps({
      wallet: {
        read: async () => {
          throw new Error('sk-secret exploded')
        },
      },
    }),
    owner,
  )

  assert.equal(captured.status, 502)
  assert.equal(captured.body.includes('sk-secret'), false)
  assert.equal(
    (JSON.parse(captured.body) as { error: { code: string } }).error.code,
    'wallet/balance-failed',
  )
})

test('apply registers one required-auth prefix route and passes the admitted peer', async () => {
  interface RegisteredRoute {
    kind: string
    path: string
    auth?: string
    handler: (req: IncomingMessage, res: ServerResponse, peer?: RoutePeer) => void | Promise<void>
  }

  let injected: readonly string[] | undefined
  let route: RegisteredRoute | undefined
  const labels: string[] = []
  const webCtx = {
    webServer: {
      register(input: RegisteredRoute): () => void {
        route = input
        return () => undefined
      },
    },
    effect(execute: () => () => unknown, label?: string): unknown {
      labels.push(label ?? '')
      return execute()
    },
  }
  const ctx = {
    get(): unknown {
      return undefined
    },
    inject(names: readonly string[], callback: (context: typeof webCtx) => void): void {
      injected = names
      callback(webCtx)
    },
  }

  apply(ctx as unknown as Parameters<typeof apply>[0])

  assert.deepEqual(injected, ['webServer'])
  assert.equal(route?.kind, 'prefix')
  assert.equal(route?.path, '/wallet-pill')
  assert.equal(route?.auth, 'required')
  assert.deepEqual(labels, ['wallet-pill: http route'])

  const admitted = response()
  await route?.handler(request('GET', '/wallet-pill/status'), admitted.res, owner)
  assert.equal(admitted.captured.status, 200)

  const refused = response()
  await route?.handler(request('GET', '/wallet-pill/status'), refused.res)
  assert.equal(refused.captured.status, 403)
})
