/**
 * TEMP lab only: re-extract the one-per-preset Pro samples the skeleton lab uses,
 * so poseSequence gets MediaPipe world landmarks. Does not change app UI.
 */
require('dotenv').config()
const { Pool } = require('pg')

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false },
})

function trainModalUrl() {
  let url = (process.env.TRAIN_MODAL_WEBHOOK_URL || '').trim()
  if (
    (url.startsWith('"') && url.endsWith('"')) ||
    (url.startsWith("'") && url.endsWith("'"))
  ) {
    url = url.slice(1, -1)
  }
  return url.replace(/\/+$/, '')
}

function viewRank(v) {
  return v === 'front' ? 0 : String(v).startsWith('side') ? 1 : 2
}

async function main() {
  const modalUrl = trainModalUrl()
  if (!modalUrl) throw new Error('TRAIN_MODAL_WEBHOOK_URL missing')

  const r = await pool.query(`
    SELECT ts.id AS "sampleId",
           tv.id AS "trainVideoId",
           tv."strokePreset",
           tv."strokeLabel",
           tv."strokeName",
           tvp."viewProfile",
           tv."secureUrl",
           tv."cloudinaryPublicId",
           ts.status,
           ts."frameCount"
    FROM train_sample ts
    JOIN train_video tv ON tv.id = ts."trainVideoId"
    JOIN train_video_view_profile tvp ON tvp."trainVideoId" = tv.id
    WHERE ts.status = 'completed' AND COALESCE(ts."frameCount", 0) > 0
      AND tv."strokePreset" IS NOT NULL
  `)

  const best = new Map()
  for (const row of r.rows) {
    const prev = best.get(row.strokePreset)
    const cand = {
      ...row,
      _rank: viewRank(row.viewProfile),
    }
    if (
      !prev ||
      cand._rank < prev._rank ||
      (cand._rank === prev._rank && String(row.strokeLabel || '').localeCompare(String(prev.strokeLabel || '')) < 0)
    ) {
      best.set(row.strokePreset, cand)
    }
  }

  const targets = [...best.values()].sort((a, b) =>
    String(a.strokeLabel || a.strokePreset).localeCompare(String(b.strokeLabel || b.strokePreset))
  )

  console.log(
    JSON.stringify(
      {
        modalUrl,
        count: targets.length,
        targets: targets.map((t) => ({
          sampleId: t.sampleId,
          strokePreset: t.strokePreset,
          label: t.strokeLabel,
          viewProfile: t.viewProfile,
          hasSecureUrl: Boolean(t.secureUrl),
        })),
      },
      null,
      2
    )
  )

  const only = process.argv.slice(2).filter((a) => !a.startsWith('--'))
  const dry = process.argv.includes('--dry')
  const selected = only.length
    ? targets.filter((t) => only.includes(t.sampleId) || only.includes(t.strokePreset))
    : targets

  if (!selected.length) throw new Error('No matching lab samples')
  if (dry) {
    console.log('Dry run only — not calling Modal')
    await pool.end()
    return
  }

  const results = []
  for (const t of selected) {
    const videoUrl = t.secureUrl
    if (!videoUrl || /localhost|127\.0\.0\.1/i.test(videoUrl)) {
      results.push({ sampleId: t.sampleId, ok: false, error: 'Missing public secureUrl' })
      continue
    }

    // Mark processing so the lab doesn't silently serve stale completed rows mid-run.
    await pool.query(
      `UPDATE train_sample SET status = 'processing', "errorMessage" = NULL, "updatedAt" = NOW() WHERE id = $1`,
      [t.sampleId]
    )

    console.log(`[lab-reextract] ${t.strokePreset} ${t.sampleId} → Modal…`)
    const t0 = Date.now()
    try {
      const res = await fetch(modalUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          video_url: videoUrl,
          sample_id: t.sampleId,
          movement_label: t.strokeName || t.strokeLabel || t.strokePreset,
          train_video_id: t.trainVideoId,
        }),
      })
      const body = await res.json().catch(() => null)
      const ok = res.ok && body?.status === 'success'
      console.log(`[lab-reextract] ${t.strokePreset}`, {
        status: res.status,
        bodyStatus: body?.status,
        message: body?.message ?? null,
        ms: Date.now() - t0,
      })
      if (!ok) {
        await pool.query(
          `UPDATE train_sample SET status = 'failed', "errorMessage" = $2, "updatedAt" = NOW() WHERE id = $1`,
          [t.sampleId, body?.message || `Modal HTTP ${res.status}`]
        )
      }
      results.push({
        sampleId: t.sampleId,
        strokePreset: t.strokePreset,
        ok,
        status: res.status,
        body,
        ms: Date.now() - t0,
      })
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      await pool.query(
        `UPDATE train_sample SET status = 'failed', "errorMessage" = $2, "updatedAt" = NOW() WHERE id = $1`,
        [t.sampleId, msg]
      )
      results.push({ sampleId: t.sampleId, strokePreset: t.strokePreset, ok: false, error: msg })
    }
  }

  // Verify world coverage on completed rows.
  const verify = []
  for (const t of selected) {
    const row = await pool.query(
      `SELECT status, "frameCount", "poseSequence", "extractionMeta" FROM train_sample WHERE id = $1`,
      [t.sampleId]
    )
    const s = row.rows[0]
    const seq = s?.poseSequence
    let withWorld = 0
    if (Array.isArray(seq)) {
      for (const f of seq) {
        if (f?.world && typeof f.world === 'object' && Object.keys(f.world).length >= 8) withWorld++
      }
    }
    verify.push({
      sampleId: t.sampleId,
      strokePreset: t.strokePreset,
      status: s?.status,
      frameCount: s?.frameCount,
      frames: Array.isArray(seq) ? seq.length : 0,
      withWorld,
      worldPct: Array.isArray(seq) && seq.length ? +(withWorld / seq.length).toFixed(2) : 0,
      impactFrame: s?.extractionMeta?.impactFrame ?? s?.extractionMeta?.impact_frame ?? null,
    })
  }

  console.log(JSON.stringify({ results, verify }, null, 2))
  await pool.end()
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
