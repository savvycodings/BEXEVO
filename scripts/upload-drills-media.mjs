/**
 * Upload all drillsMEDIA progression mp4s to production BEXEVO.
 *
 * Usage (PowerShell):
 *   $env:DRILLS_UPLOAD_SECRET="..."
 *   node scripts/upload-drills-media.mjs
 */
import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '../../drillsMEDIA')
const BASE = process.env.DRILLS_UPLOAD_BASE || 'https://bexevo-production.up.railway.app'
const SECRET = process.env.DRILLS_UPLOAD_SECRET?.trim()

if (!SECRET) {
  console.error('Set DRILLS_UPLOAD_SECRET')
  process.exit(1)
}

const FILES = [
  // Bandeja
  {
    key: 'bandeja/01-primary.mp4',
    file: path.join(
      ROOT,
      'Bandeja__Bandeja/01-primera-progresion__primary-progression/video/Bandeja (no pala).mp4'
    ),
  },
  {
    key: 'bandeja/02-secondary.mp4',
    file: path.join(
      ROOT,
      'Bandeja__Bandeja/02-segunda-progresion__secondary-progression/video/Bandeja sin bola (2da progresion).mp4'
    ),
  },
  {
    key: 'bandeja/03-tertiary.mp4',
    file: path.join(
      ROOT,
      'Bandeja__Bandeja/03-tercera-progresion__tertiary-progression/video/Bandeja con bola (3ra progresion).mp4'
    ),
  },
  {
    key: 'bandeja/04-final.mp4',
    file: path.join(
      ROOT,
      'Bandeja__Bandeja/04-golpe-final-extras__final-shot-extras/video/Golpe final Bandeja.mp4'
    ),
  },
  // Remate plano / Flat smash
  {
    key: 'remate-plano/01-primary.mp4',
    file: path.join(
      ROOT,
      'Remate plano__Flat smash/01-primera-progresion__primary-progression/video/Remate Plano (1ra progresion).mp4'
    ),
  },
  {
    key: 'remate-plano/02-secondary.mp4',
    file: path.join(
      ROOT,
      'Remate plano__Flat smash/02-segunda-progresion__secondary-progression/video/Remate plano (2da progresion).mp4'
    ),
  },
  {
    key: 'remate-plano/03-tertiary.mp4',
    file: path.join(
      ROOT,
      'Remate plano__Flat smash/03-tercera-progresion__tertiary-progression/video/Remate plano (3ra progresion).mp4'
    ),
  },
  {
    key: 'remate-plano/03-tertiary-slomo.mp4',
    file: path.join(
      ROOT,
      'Remate plano__Flat smash/03-tercera-progresion__tertiary-progression/video/Remate Plano Slo mo.mp4'
    ),
  },
  {
    key: 'remate-plano/04-final.mp4',
    file: path.join(
      ROOT,
      'Remate plano__Flat smash/04-golpe-final-extras__final-shot-extras/video/Remate plano terminacion slomo.mp4'
    ),
  },
  // Drive de derecha / Forehand drive — final only for now
  {
    key: 'drive-derecha/04-final.mp4',
    file: path.join(
      ROOT,
      'Drive de derecha__Forehand drive/04-golpe-final-extras__final-shot-extras/video/Golpe de derecha (Lado Izq).mp4'
    ),
  },
  // Drive de revés / Backhand drive — primary, secondary, final (tertiary still missing)
  {
    key: 'drive-reves/01-primary.mp4',
    file: path.join(
      ROOT,
      'Drive de reves__Backhand drive/01-primera-progresion__primary-progression/video/Golpe de reves progresion 1.mp4'
    ),
  },
  {
    key: 'drive-reves/02-secondary.mp4',
    file: path.join(
      ROOT,
      'Drive de reves__Backhand drive/02-segunda-progresion__secondary-progression/video/Golpe de reves progresion 2.mp4'
    ),
  },
  {
    key: 'drive-reves/04-final.mp4',
    file: path.join(
      ROOT,
      'Drive de reves__Backhand drive/04-golpe-final-extras__final-shot-extras/video/Golpe de Reves (Lado Izquierdo).mp4'
    ),
  },
  // Remate liftado / Topspin smash — primary, secondary, final (tertiary still missing)
  {
    key: 'remate-liftado/01-primary.mp4',
    file: path.join(
      ROOT,
      'Remate liftado__Topspin smash/01-primera-progresion__primary-progression/video/Remate liftado.mp4'
    ),
  },
  {
    key: 'remate-liftado/02-secondary.mp4',
    file: path.join(
      ROOT,
      'Remate liftado__Topspin smash/02-segunda-progresion__secondary-progression/video/Remate liftado progresion 2.mp4'
    ),
  },
  {
    key: 'remate-liftado/04-final.mp4',
    file: path.join(
      ROOT,
      'Remate liftado__Topspin smash/04-golpe-final-extras__final-shot-extras/video/Remate liftado.mp4'
    ),
  },
  // Volea de derecha / Forehand volley — primary, secondary, tertiary (final still missing)
  {
    key: 'volea-derecha/01-primary.mp4',
    file: path.join(
      ROOT,
      'Volea de derecha__Forehand volley/01-primera-progresion__primary-progression/video/Muestra sin pala.mp4'
    ),
  },
  {
    key: 'volea-derecha/02-secondary.mp4',
    file: path.join(
      ROOT,
      'Volea de derecha__Forehand volley/02-segunda-progresion__secondary-progression/video/Volea de derecha progresion 2.mp4'
    ),
  },
  {
    key: 'volea-derecha/03-tertiary.mp4',
    file: path.join(
      ROOT,
      'Volea de derecha__Forehand volley/03-tercera-progresion__tertiary-progression/video/Volea de derecha progresion 3.mp4'
    ),
  },
  // Volea de revés (cortada) / Backhand volley (slice) — primary, secondary, final (tertiary still missing)
  {
    key: 'volea-reves/01-primary.mp4',
    file: path.join(
      ROOT,
      'Volea de reves (cortada)__Backhand volley (slice)/01-primera-progresion__primary-progression/video/Entreno manos juntas.mp4'
    ),
  },
  {
    key: 'volea-reves/02-secondary.mp4',
    file: path.join(
      ROOT,
      'Volea de reves (cortada)__Backhand volley (slice)/02-segunda-progresion__secondary-progression/video/Volea de reves progresion 2.mp4'
    ),
  },
  {
    key: 'volea-reves/04-final.mp4',
    file: path.join(
      ROOT,
      'Volea de reves (cortada)__Backhand volley (slice)/04-golpe-final-extras__final-shot-extras/video/Volea de reves final.mp4'
    ),
  },
  // Bote pronto / Early bounce — primary, secondary, final (tertiary still missing)
  {
    key: 'bote-pronto/01-primary.mp4',
    file: path.join(
      ROOT,
      'Bote pronto__Early bounce/01-primera-progresion__primary-progression/video/Bote pronto progresion.mp4'
    ),
  },
  {
    key: 'bote-pronto/02-secondary.mp4',
    file: path.join(
      ROOT,
      'Bote pronto__Early bounce/02-segunda-progresion__secondary-progression/video/Bote pronto 2da progresion.mp4'
    ),
  },
  {
    key: 'bote-pronto/04-final.mp4',
    file: path.join(
      ROOT,
      'Bote pronto__Early bounce/04-golpe-final-extras__final-shot-extras/video/Bote pronto final.mp4'
    ),
  },
  // Saques / Serves — primary (+ front angle chooser), secondary, final (tertiary still missing)
  // Skip Saque progresion 2.2 — alternate take, ~128MB, not used in the app.
  {
    key: 'saques/01-primary.mp4',
    file: path.join(
      ROOT,
      'Saques__Serves/01-primera-progresion__primary-progression/video/Saque Progresion 1.mp4'
    ),
  },
  {
    key: 'saques/01-primary-front.mp4',
    file: path.join(
      ROOT,
      'Saques__Serves/01-primera-progresion__primary-progression/video/Saque Progresion 1 de frente.mp4'
    ),
  },
  {
    key: 'saques/02-secondary.mp4',
    file: path.join(
      ROOT,
      'Saques__Serves/02-segunda-progresion__secondary-progression/video/Saque Progresion 2.mp4'
    ),
  },
  {
    key: 'saques/04-final.mp4',
    file: path.join(
      ROOT,
      'Saques__Serves/04-golpe-final-extras__final-shot-extras/video/Saque final (Lado izq de la pista).mp4'
    ),
  },
  // Globo de derecha / Forehand lob — primary + final (left side)
  {
    key: 'globo-derecha/01-primary.mp4',
    file: path.join(
      ROOT,
      'Globo de derecha__Forehand lob/01-primera-progresion__primary-progression/video/Globo de derecha 1ra progresion (Lado Izquierdo de la pista).mp4'
    ),
  },
  {
    key: 'globo-derecha/04-final.mp4',
    file: path.join(
      ROOT,
      'Globo de derecha__Forehand lob/04-golpe-final-extras__final-shot-extras/video/Globo de derecha  final  (Lado Izquierdo de la pista).mp4'
    ),
  },
  // Globo de pared derecha / Forehand lob off the wall — primary only
  {
    key: 'globo-pared-derecha/01-primary.mp4',
    file: path.join(
      ROOT,
      'Globo de pared derecha__Forehand lob off the wall/01-primera-progresion__primary-progression/video/Globo de pared Derecha (Lado izquierdo de la pista).mp4'
    ),
  },
  // Globo de revés sin pared / Backhand lob — primary + final (secondary/tertiary still missing)
  {
    key: 'globo-reves/01-primary.mp4',
    file: path.join(
      ROOT,
      'Globo de reves__Backhand lob/01-primera-progresion__primary-progression/video/Globo de reves sin pared lado Izq de la pista.mp4'
    ),
  },
  {
    key: 'globo-reves/04-final.mp4',
    file: path.join(
      ROOT,
      'Globo de reves__Backhand lob/04-golpe-final-extras__final-shot-extras/video/Globo de reves lado izquierdo final.mp4'
    ),
  },
  // Chiquita con pared — primary only
  {
    key: 'chiquita-pared/01-primary.mp4',
    file: path.join(
      ROOT,
      'Chiquita con pared__Chiquita off the wall/01-primera-progresion__primary-progression/video/Chiquita con pared.mp4'
    ),
  },
  // Giro de doble pared lado revés — primary + final
  {
    key: 'doble-pared-reves/01-primary.mp4',
    file: path.join(
      ROOT,
      'Giro de doble pared lado reves__Backhand double-wall turn/01-primera-progresion__primary-progression/video/Giro de doble pared lado reves 1 progresion.mp4'
    ),
  },
  {
    key: 'doble-pared-reves/04-final.mp4',
    file: path.join(
      ROOT,
      'Giro de doble pared lado reves__Backhand double-wall turn/04-golpe-final-extras__final-shot-extras/video/Giro de doble pared lado reves.mp4'
    ),
  },
  // Globo de pared revés — primary only, right side
  {
    key: 'globo-pared-reves/01-primary.mp4',
    file: path.join(
      ROOT,
      'Globo de pared reves__Backhand lob off the wall/01-primera-progresion__primary-progression/video/Globo de pared Reves (Lado derecho de la pista).mp4'
    ),
  },
  // Forehand off the wall (side and back) — primary + final (secondary/tertiary still missing)
  {
    key: 'lateral-fondo-derecha/01-primary.mp4',
    file: path.join(
      ROOT,
      'Lado derecho lateral fondo__Right side side-to-back wall/01-primera-progresion__primary-progression/video/Lado derercho, lateral fondo.mp4'
    ),
  },
  {
    key: 'lateral-fondo-derecha/04-final.mp4',
    file: path.join(
      ROOT,
      'Lado derecho lateral fondo__Right side side-to-back wall/04-golpe-final-extras__final-shot-extras/video/Golpe de derecha con pared.mp4'
    ),
  },
]

async function uploadOne({ key, file }) {
  if (!fs.existsSync(file)) {
    throw new Error(`Missing file: ${file}`)
  }
  const buf = fs.readFileSync(file)
  const form = new FormData()
  form.append('key', key)
  form.append('file', new Blob([buf], { type: 'video/mp4' }), path.basename(file))
  const res = await fetch(`${BASE}/drills/media/upload`, {
    method: 'POST',
    headers: { 'x-drills-upload-secret': SECRET },
    body: form,
  })
  const text = await res.text()
  let json
  try {
    json = JSON.parse(text)
  } catch {
    json = { raw: text }
  }
  if (!res.ok) {
    throw new Error(`Upload failed ${key}: ${res.status} ${text}`)
  }
  console.log('OK', key, json.bytes, json.url)
}

for (const item of FILES) {
  await uploadOne(item)
}
console.log(`Done — ${FILES.length} videos`)
