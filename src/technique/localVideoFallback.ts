import type express from 'express'
import { Readable } from 'stream'
import type { ReadableStream as WebReadableStream } from 'stream/web'
import { isProductionEnv } from '../e2e/fakes'

/**
 * Local-auth testing only: when a clip was uploaded to production, stream it from there.
 * Off unless LOCAL_VIDEO_FALLBACK_URL is set, and never on in production or on Railway.
 */
export function localVideoFallbackBase(env: NodeJS.ProcessEnv = process.env): string | null {
  const base = String(env.LOCAL_VIDEO_FALLBACK_URL ?? '').trim().replace(/\/+$/, '')
  if (!base || isProductionEnv(env)) return null
  if (env.RAILWAY_ENVIRONMENT || env.RAILWAY_ENVIRONMENT_NAME || env.RAILWAY_PROJECT_ID) return null
  const self = String(env.BETTER_AUTH_URL ?? '').trim()
  if (!/ngrok|localhost|127\.0\.0\.1/i.test(self)) return null
  return base
}

const PASS_HEADERS = ['content-type', 'content-length', 'content-range', 'accept-ranges']

/** Streams `/technique/video/:id` from the fallback host. Returns false when it can't. */
export async function streamLocalVideoFallback(
  id: string,
  req: express.Request,
  res: express.Response
): Promise<boolean> {
  const base = localVideoFallbackBase()
  if (!base) return false

  const abort = new AbortController()
  res.on('close', () => abort.abort())
  try {
    const headers: Record<string, string> = { 'accept-encoding': 'identity' }
    if (req.headers.range) headers.range = req.headers.range
    const upstream = await fetch(`${base}/technique/video/${encodeURIComponent(id)}`, {
      headers,
      signal: abort.signal,
    })
    if (!upstream.ok || !upstream.body) {
      await upstream.body?.cancel().catch(() => undefined)
      return false
    }
    res.status(upstream.status)
    for (const name of PASS_HEADERS) {
      const value = upstream.headers.get(name)
      if (value) res.setHeader(name, value)
    }
    const body = Readable.fromWeb(upstream.body as unknown as WebReadableStream)
    body.on('error', () => res.destroy())
    body.pipe(res)
    return true
  } catch (e) {
    if (!abort.signal.aborted) console.warn('[Technique] Local video fallback failed', e)
    return false
  }
}
