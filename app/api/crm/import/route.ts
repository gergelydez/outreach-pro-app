import { route, json, body, str, int, HttpError } from '@/lib/crm/api'
import { parseLines, importOne, startImportJob, type ImportResult } from '@/lib/crm/bulk-import'
import { asCountry } from '@/lib/crm/countries'
import { placesKey } from '@/lib/crm/providers/google-places'
import { runPendingAudits } from '@/lib/crm/audit-runner'

export const maxDuration = 60
export const dynamic = 'force-dynamic'

// Importă o listă lipită (nume + telefon pe rând), câteva firme pe cerere; interfața continuă de la `offset`
export const POST = route(async (req: Request) => {
  const b = await body<{ text?: string; country?: string; offset?: number; job_id?: string; google_api_key?: string }>(req)
  const apiKey = str(b.google_api_key, 200)
  if (!placesKey(apiKey)) throw new HttpError(503, 'No Google Places key: add it in the app Settings page or as GOOGLE_PLACES_API_KEY in Vercel.')
  const lines = parseLines(String(b.text || ''), 100)
  if (!lines.length) throw new HttpError(400, 'Lipește cel puțin o firmă (nume și telefon pe același rând).')
  const country = asCountry(b.country)
  const offset = int(b.offset, 0, 0, 100)
  const jobId = str(b.job_id, 60) || await startImportJob(lines.length)
  const started = Date.now()
  const results: ImportResult[] = []
  let i = offset
  for (; i < lines.length && Date.now() - started < 35_000; i++) {
    try { results.push(await importOne(lines[i], { country, jobId, apiKey })) }
    catch (e) { results.push({ line: lines[i].raw, status: 'skipped', note: e instanceof Error ? e.message.slice(0, 160) : 'eroare' }) }
  }
  // verificăm imediat site-urile firmelor noi (are / nu are site)
  while (Date.now() - started < 48_000) { const r = await runPendingAudits(8); if (!r.remaining || !r.processed.length) break }
  return json({ results, offset: i, total: lines.length, done: i >= lines.length, job_id: jobId })
})
