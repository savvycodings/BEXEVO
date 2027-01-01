import fs from 'fs'
import path from 'path'
import { Router, type Response } from 'express'
import multer from 'multer'
import {
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3'
import { Readable } from 'stream'

const router = Router()
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 80 * 1024 * 1024 },
})

const SHOTS = new Set([
  'forehand_volley',
  'backhand_volley',
  'forehand_drive',
  'backhand_drive',
  'forehand_lob',
  'backhand_lob',
  'bandeja',
  'smash',
  'slice_serve',
])

const VIEWS = new Set([
  'front',
  'behind',
  'side',
  'deg45_right_side_left_camera',
  'deg45_right_side_right_camera',
  'deg45_left_side_right_camera',
  'deg45_left_side_left_camera',
])

function idealFormS3Configured() {
  return !!(
    process.env.IDEAL_FORM_S3_ENDPOINT?.trim() &&
    process.env.IDEAL_FORM_S3_BUCKET?.trim() &&
    process.env.IDEAL_FORM_S3_ACCESS_KEY_ID?.trim() &&
    process.env.IDEAL_FORM_S3_SECRET_ACCESS_KEY?.trim()
  )
}

function getIdealFormS3() {
  if (!idealFormS3Configured()) {
    throw new Error('Ideal form S3 is not configured')
  }
  return {
    client: new S3Client({
      endpoint: process.env.IDEAL_FORM_S3_ENDPOINT!.trim(),
      region: (process.env.IDEAL_FORM_S3_REGION || 'auto').trim(),
      credentials: {
        accessKeyId: process.env.IDEAL_FORM_S3_ACCESS_KEY_ID!.trim(),
        secretAccessKey: process.env.IDEAL_FORM_S3_SECRET_ACCESS_KEY!.trim(),
      },
      forcePathStyle: true,
    }),
    bucket: process.env.IDEAL_FORM_S3_BUCKET!.trim(),
  }
}

/** Local staging folder, used when this machine has the clips and the bucket is not wired yet. */
function idealFormLocalRoot(): string | null {
  const env = process.env.IDEAL_FORM_MEDIA_ROOT?.trim()
  const candidates = [env, path.join(process.cwd(), 'idealFormMEDIA'), path.join(process.cwd(), '..', 'idealFormMEDIA')]
  for (const dir of candidates) {
    if (dir && fs.existsSync(dir)) return dir
  }
  return null
}

function parseShotView(shotRaw: string, viewRaw: string): { shot: string; view: string; file: string } | null {
  const shot = shotRaw.trim()
  const view = viewRaw.trim().replace(/\.mp4$/i, '')
  if (!SHOTS.has(shot) || !VIEWS.has(view)) return null
  return { shot, view, file: `${view}.mp4` }
}

function localFile(shot: string, file: string): string | null {
  const root = idealFormLocalRoot()
  if (!root) return null
  const abs = path.join(root, shot, file)
  if (!abs.startsWith(root)) return null
  return fs.existsSync(abs) ? abs : null
}

function uploadAuthorized(req: { header: (n: string) => string | undefined }) {
  const expected = process.env.IDEAL_FORM_UPLOAD_SECRET?.trim()
  if (!expected) return false
  const got =
    req.header('x-ideal-form-upload-secret')?.trim() ||
    req.header('authorization')?.replace(/^Bearer\s+/i, '').trim()
  return !!got && got === expected
}

function pipeS3Body(body: unknown, res: Response) {
  if (!body) {
    res.status(404).json({ error: 'Empty object' })
    return
  }
  if (typeof (body as { pipe?: unknown }).pipe === 'function') {
    ;(body as Readable).pipe(res)
    return
  }
  if (typeof (body as { transformToWebStream?: unknown }).transformToWebStream === 'function') {
    Readable.fromWeb((body as { transformToWebStream: () => import('stream/web').ReadableStream }).transformToWebStream()).pipe(res)
    return
  }
  res.status(500).json({ error: 'Unsupported S3 body type' })
}

function streamLocal(filePath: string, range: string | undefined, res: Response) {
  const fileSize = fs.statSync(filePath).size
  res.setHeader('Content-Type', 'video/mp4')
  res.setHeader('Accept-Ranges', 'bytes')
  res.setHeader('Cache-Control', 'public, max-age=86400')

  if (range && fileSize > 0) {
    const matches = /bytes=(\d*)-(\d*)/.exec(range)
    const start = matches?.[1] ? parseInt(matches[1], 10) : 0
    const end = matches?.[2] ? parseInt(matches[2], 10) : fileSize - 1
    const safeStart = Number.isFinite(start) ? Math.max(0, start) : 0
    const safeEnd = Number.isFinite(end) ? Math.min(end, fileSize - 1) : fileSize - 1
    if (safeStart > safeEnd || safeStart >= fileSize) {
      res.status(416).setHeader('Content-Range', `bytes */${fileSize}`)
      return res.end()
    }
    res.status(206)
    res.setHeader('Content-Range', `bytes ${safeStart}-${safeEnd}/${fileSize}`)
    res.setHeader('Content-Length', String(safeEnd - safeStart + 1))
    fs.createReadStream(filePath, { start: safeStart, end: safeEnd }).pipe(res)
    return
  }

  res.setHeader('Content-Length', String(fileSize))
  fs.createReadStream(filePath).pipe(res)
}

async function streamS3(key: string, range: string | undefined, res: Response) {
  const { client, bucket } = getIdealFormS3()
  let contentLength: number | undefined
  try {
    const head = await client.send(new HeadObjectCommand({ Bucket: bucket, Key: key }))
    contentLength = head.ContentLength
  } catch (e: unknown) {
    const err = e as { name?: string; $metadata?: { httpStatusCode?: number } }
    if (err?.name === 'NotFound' || err?.$metadata?.httpStatusCode === 404) {
      return res.status(404).json({ error: 'Video not found' })
    }
    throw e
  }

  const fileSize = contentLength ?? 0
  res.setHeader('Content-Type', 'video/mp4')
  res.setHeader('Accept-Ranges', 'bytes')
  res.setHeader('Cache-Control', 'public, max-age=86400')

  if (range && fileSize > 0) {
    const matches = /bytes=(\d*)-(\d*)/.exec(range)
    const start = matches?.[1] ? parseInt(matches[1], 10) : 0
    const end = matches?.[2] ? parseInt(matches[2], 10) : fileSize - 1
    const safeStart = Number.isFinite(start) ? Math.max(0, start) : 0
    const safeEnd = Number.isFinite(end) ? Math.min(end, fileSize - 1) : fileSize - 1
    if (safeStart > safeEnd || safeStart >= fileSize) {
      res.status(416).setHeader('Content-Range', `bytes */${fileSize}`)
      return res.end()
    }
    const obj = await client.send(
      new GetObjectCommand({
        Bucket: bucket,
        Key: key,
        Range: `bytes=${safeStart}-${safeEnd}`,
      })
    )
    res.status(206)
    res.setHeader('Content-Range', `bytes ${safeStart}-${safeEnd}/${fileSize}`)
    res.setHeader('Content-Length', String(safeEnd - safeStart + 1))
    pipeS3Body(obj.Body, res)
    return
  }

  const obj = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }))
  if (fileSize > 0) res.setHeader('Content-Length', String(fileSize))
  pipeS3Body(obj.Body, res)
}

router.get('/media/health', (_req, res) => {
  res.json({
    configured: idealFormS3Configured(),
    local: !!idealFormLocalRoot(),
    bucket: process.env.IDEAL_FORM_S3_BUCKET || null,
  })
})

/**
 * GET /ideal-form/media/:shot/:view
 * Example: /ideal-form/media/forehand_volley/front
 */
router.get('/media/:shot/:view', async (req, res) => {
  try {
    const parsed = parseShotView(String(req.params.shot || ''), String(req.params.view || ''))
    if (!parsed) {
      return res.status(400).json({ error: 'Invalid ideal form media path' })
    }
    const disk = localFile(parsed.shot, parsed.file)
    if (disk) {
      streamLocal(disk, req.headers.range, res)
      return
    }
    if (!idealFormS3Configured()) {
      return res.status(404).json({ error: 'Video not found' })
    }
    await streamS3(`ideal-form/${parsed.shot}/${parsed.file}`, req.headers.range, res)
  } catch (e: unknown) {
    const message = e instanceof Error ? e.message : String(e)
    console.error('[IdealFormMedia] stream error:', message)
    if (!res.headersSent) {
      return res.status(500).json({ error: 'Failed to stream ideal form video' })
    }
  }
})

/**
 * POST /ideal-form/media/upload
 * multipart: key=forehand_volley/front.mp4, file=<mp4>
 */
router.post('/media/upload', upload.single('file'), async (req, res) => {
  try {
    if (!uploadAuthorized(req)) {
      return res.status(401).json({ error: 'Unauthorized' })
    }
    if (!idealFormS3Configured()) {
      return res.status(503).json({ error: 'Ideal form media storage not configured' })
    }
    const rawKey = String((req.body as { key?: unknown })?.key || '').trim()
    const parts = rawKey.replace(/^ideal-form\//i, '').split('/').filter(Boolean)
    const parsed = parts.length === 2 ? parseShotView(parts[0], parts[1]) : null
    if (!parsed) {
      return res.status(400).json({ error: 'Invalid key (expected shot/view.mp4)' })
    }
    const file = req.file
    if (!file?.buffer?.length) {
      return res.status(400).json({ error: 'Missing file' })
    }
    const key = `ideal-form/${parsed.shot}/${parsed.file}`
    const { client, bucket } = getIdealFormS3()
    await client.send(
      new PutObjectCommand({
        Bucket: bucket,
        Key: key,
        Body: file.buffer,
        ContentType: 'video/mp4',
      })
    )
    return res.json({
      ok: true,
      key,
      bytes: file.buffer.length,
      url: `/ideal-form/media/${parsed.shot}/${parsed.view}`,
    })
  } catch (e: unknown) {
    const message = e instanceof Error ? e.message : String(e)
    console.error('[IdealFormMedia] upload error:', message)
    return res.status(500).json({ error: 'Failed to upload ideal form video' })
  }
})

export default router
