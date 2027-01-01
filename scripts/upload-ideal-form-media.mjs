/**
 * Upload idealFormMEDIA clips to BEXEVO.
 *
 * Usage (PowerShell):
 *   $env:IDEAL_FORM_UPLOAD_SECRET="..."
 *   node scripts/upload-ideal-form-media.mjs
 */
import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '../../idealFormMEDIA')
const BASE = process.env.IDEAL_FORM_UPLOAD_BASE || 'https://bexevo-production.up.railway.app'
const SECRET = process.env.IDEAL_FORM_UPLOAD_SECRET?.trim()

if (!SECRET) {
  console.error('Set IDEAL_FORM_UPLOAD_SECRET')
  process.exit(1)
}

if (!fs.existsSync(ROOT)) {
  console.error(`Missing ${ROOT}`)
  process.exit(1)
}

const files = []
for (const shot of fs.readdirSync(ROOT)) {
  const dir = path.join(ROOT, shot)
  if (!fs.statSync(dir).isDirectory()) continue
  for (const file of fs.readdirSync(dir)) {
    if (!file.toLowerCase().endsWith('.mp4')) continue
    files.push({ key: `${shot}/${file}`, file: path.join(dir, file) })
  }
}

async function uploadOne({ key, file }) {
  const buf = fs.readFileSync(file)
  const form = new FormData()
  form.append('key', key)
  form.append('file', new Blob([buf], { type: 'video/mp4' }), path.basename(file))
  const res = await fetch(`${BASE}/ideal-form/media/upload`, {
    method: 'POST',
    headers: { 'x-ideal-form-upload-secret': SECRET },
    body: form,
  })
  const text = await res.text()
  if (!res.ok) throw new Error(`Upload failed ${key}: ${res.status} ${text}`)
  console.log('OK', key, buf.length)
}

for (const item of files) {
  await uploadOne(item)
}
console.log(`Done — ${files.length} videos`)
