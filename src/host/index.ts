/**
 * dsh-wallet-pill — Host half.
 *
 * Serves one read-only JSON surface for the Client half:
 *
 *   GET /wallet-pill/state[?refresh=1][&locale=..&tz=..&v=..]  balance + billing zone + prices
 *   GET /wallet-pill/status                                    health probe
 *
 * The balance comes from whichever DeepSeek route pays for the default model:
 * the browser sign-in wallet (`deepseekAccount`, Host-only) or the API-key
 * wallet. Nothing is written to disk and nothing is configurable: credentials
 * come from Host seams, the price table is compiled in, and the one-minute
 * caches live in memory.
 *
 * Transport note: the plugin registers its own prefix route instead of using
 * `connection.rpc.handle()`. The route declares `auth: 'required'` (the default
 * in the current WebServer), so source and credential admission run before the
 * handler. Because a directly managed handler owns its own response and this
 * route reads a private wallet, the handler also insists on the owner Peer.
 */
import type { IncomingMessage, ServerResponse } from 'node:http'

import type { Context } from '@deepseek-ai/cordis'

import {
  createAccountReader,
  type AccountClientMetadata,
  type AccountServiceLike,
} from './account.ts'
import { createApiKeyReader } from './balance.ts'
import { clientMetadataOf } from './metadata.ts'
import {
  MODELS,
  PRICE_TABLE_VERSION,
  nextZoneChangeAt,
  zoneAt,
  type ModelPrice,
  type PriceZone,
} from './pricing.ts'
import { createWalletReader, type BalanceState } from './wallet.ts'

/** HTTP prefix this plugin owns. The Client half must use the same string. */
export const ROUTE_PATH = '/wallet-pill'

/** Loader entry name; also the display key under the Plugin Manager. */
export const name = 'wallet-pill'

/** Credential reference the Host resolves on our behalf. */
export const CREDENTIAL_KEY = 'DEEPSEEK_API_KEY'

/**
 * The subset of the Host services this plugin uses. Declared locally until a
 * feature needs the upstream package types; importing every `@deepseek-ai/dsh-*`
 * package only to type a few methods is not worth the dependency weight.
 */
interface WebServerLike {
  register(route: {
    kind: 'prefix'
    path: string
    /** Admission policy WebServer enforces before calling the handler. */
    auth?: 'required' | 'anonymous' | 'deny'
    handler: (req: IncomingMessage, res: ServerResponse, peer?: RoutePeer) => void | Promise<void>
  }): () => void
}

/**
 * The admitted requester WebServer passes to a route handler. The wallet route
 * serves only the owner Principal; any other admitted kind receives no data.
 */
export interface RoutePeer {
  principal: { kind: string }
}

interface CredentialsLike {
  resolve(ref: string): Promise<{ value?: string } | undefined>
}

/** The part of `agentDefaultModel` that names the route the default model uses. */
interface ModelSelectionSourceLike {
  currentSelection(): { provider?: unknown } | undefined
}

export interface PricingPayload {
  zone: PriceZone
  /** Next zone edge in epoch milliseconds, or `null` when unknown. */
  nextChangeAt: number | null
  tableVersion: string
  currency: 'CNY'
  models: readonly ModelPrice[]
}

export interface WalletStatePayload {
  ok: true
  value: {
    balance: BalanceState
    pricing: PricingPayload
    /** Server clock at payload build time, so the Client can age the reading. */
    now: number
  }
}

export interface StatusPayload {
  ok: true
  value: {
    name: string
    stage: 'ready'
    route: string
  }
}

export interface ErrorEnvelope {
  ok: false
  error: { code: string; message: string }
}

/** Everything the route needs, so it can be exercised without a Host. */
export interface RouteDeps {
  wallet: {
    read(input: { force?: boolean; client: AccountClientMetadata }): Promise<BalanceState>
  }
  now?: () => number
  /** Host-local offset east of UTC, used when the browser sends no `tz`. */
  offsetSeconds?: () => number
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(JSON.stringify(body))
}

function sendError(res: ServerResponse, status: number, code: string, message: string): void {
  const envelope: ErrorEnvelope = { ok: false, error: { code, message } }
  sendJson(res, status, envelope)
}

/** `/wallet-pill/state` → `state`; anything else → `undefined`. */
export function endpointOf(url: string | undefined): string | undefined {
  const pathname = new URL(url ?? '/', 'http://localhost').pathname
  const prefix = `${ROUTE_PATH}/`
  if (!pathname.startsWith(prefix)) return undefined
  const endpoint = pathname.slice(prefix.length)
  if (endpoint.length === 0 || endpoint.includes('/')) return undefined
  return endpoint
}

/** Whether the request asked for a cache-bypassing read (`?refresh=1`). */
export function wantsRefresh(url: string | undefined): boolean {
  return new URL(url ?? '/', 'http://localhost').searchParams.get('refresh') === '1'
}

/** Host-local offset east of UTC, in seconds. */
function serverOffsetSeconds(): number {
  return -new Date().getTimezoneOffset() * 60
}

/**
 * Assemble the Client payload. Pure so the route and the tests share it.
 *
 * @param balance - the wallet reading, from either source.
 * @param nowMs - epoch milliseconds used for the billing zone.
 */
export function buildState(balance: BalanceState, nowMs: number): WalletStatePayload {
  return {
    ok: true,
    value: {
      balance,
      pricing: {
        zone: zoneAt(nowMs),
        nextChangeAt: nextZoneChangeAt(nowMs),
        tableVersion: PRICE_TABLE_VERSION,
        currency: 'CNY',
        models: MODELS,
      },
      now: nowMs,
    },
  }
}

/**
 * Handle one request under this plugin's prefix.
 *
 * Order matters: owner admission first (a refused request learns nothing about
 * the route), then method, then endpoint. WebServer has already applied the
 * route's `auth: 'required'` policy before calling this handler; the owner
 * check here is the second, plugin-owned fence for a raw handler.
 *
 * @param req - the incoming request.
 * @param res - the response to write.
 * @param deps - wallet reader and clocks.
 * @param peer - the admitted Peer WebServer passes to the handler.
 */
export async function handleRequest(
  req: IncomingMessage,
  res: ServerResponse,
  deps: RouteDeps,
  peer?: RoutePeer,
): Promise<void> {
  if (peer?.principal.kind !== 'owner') {
    res.statusCode = 403
    res.end()
    return
  }

  if (req.method !== 'GET') {
    res.setHeader('allow', 'GET')
    res.statusCode = 405
    res.end()
    return
  }

  const endpoint = endpointOf(req.url)
  if (endpoint === undefined) {
    sendError(res, 404, 'wallet/bad-request', 'unknown endpoint')
    return
  }

  if (endpoint === 'status') {
    const payload: StatusPayload = {
      ok: true,
      value: { name, stage: 'ready', route: ROUTE_PATH },
    }
    sendJson(res, 200, payload)
    return
  }

  if (endpoint === 'state') {
    try {
      const client = clientMetadataOf(req.url, (deps.offsetSeconds ?? serverOffsetSeconds)())
      const balance = await deps.wallet.read({ force: wantsRefresh(req.url), client })
      sendJson(res, 200, buildState(balance, (deps.now ?? Date.now)()))
    } catch {
      sendError(res, 502, 'wallet/balance-failed', 'balance read failed')
    }
    return
  }

  sendError(res, 404, 'wallet/bad-request', `unknown endpoint ${JSON.stringify(endpoint)}`)
}

/**
 * Resolve the API key through the Host seam. The key is only ever read inside
 * this process; it never reaches the browser or the response body.
 */
async function resolveApiKey(ctx: Context): Promise<string | undefined> {
  const credentials = ctx.get('credentials') as CredentialsLike | undefined
  if (credentials === undefined || typeof credentials.resolve !== 'function') return undefined
  const hit = await credentials.resolve(CREDENTIAL_KEY)
  return hit?.value
}

/**
 * Resolve the account service, or `undefined` when this DSH build has no
 * account route. Older compositions simply keep the API-key behaviour.
 */
function accountServiceOf(ctx: Context): AccountServiceLike | undefined {
  const service = ctx.get('deepseekAccount') as AccountServiceLike | undefined
  if (service === undefined) return undefined
  if (typeof service.getState !== 'function' || typeof service.getBalance !== 'function') {
    return undefined
  }
  return service
}

/**
 * Read the provider id of the current default model. Sessions can override the
 * default selection, so this is the documented approximation the pill uses to
 * decide which wallet it is spending from.
 */
function providerOf(ctx: Context): string | undefined {
  const model = ctx.get('agentDefaultModel') as ModelSelectionSourceLike | undefined
  if (model === undefined || typeof model.currentSelection !== 'function') return undefined
  try {
    const provider = model.currentSelection()?.provider
    return typeof provider === 'string' && provider.length > 0 ? provider : undefined
  } catch {
    return undefined
  }
}

/**
 * Register the plugin's Host surface.
 *
 * A profile bundle can be mounted into a running process, so the Web server is
 * reached through a deferred injection rather than a property read at apply
 * time. The route itself carries `auth: 'required'`, which WebServer resolves
 * through the composition's authentication provider; read-balance and
 * account-provider services stay optional and are resolved lazily.
 *
 * The wallet sources are resolved lazily inside the handler (`ctx.get`), so a
 * composition without the account service still registers the route.
 *
 * @param ctx - plugin context; every registration made through it is disposed
 *   when the plugin unloads.
 */
export function apply(ctx: Context): void {
  const wallet = createWalletReader({
    apiKey: createApiKeyReader({ resolveKey: () => resolveApiKey(ctx) }),
    account: createAccountReader({ service: () => accountServiceOf(ctx) }),
    provider: () => providerOf(ctx),
  })

  ctx.inject(['webServer'], (webCtx) => {
    let webServer: WebServerLike
    try {
      // The injected context resolves services as properties; the local
      // interface keeps that contract without the upstream service types.
      const deps = webCtx as unknown as { webServer: WebServerLike }
      webServer = deps.webServer
    } catch {
      return
    }

    const dispose = webServer.register({
      kind: 'prefix',
      path: ROUTE_PATH,
      auth: 'required',
      handler: (req, res, peer) => handleRequest(req, res, { wallet }, peer),
    })

    webCtx.effect(() => dispose, 'wallet-pill: http route')
  })
}
