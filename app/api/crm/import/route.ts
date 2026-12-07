import { route, json, body, str, int, HttpError } from '@/lib/crm/api'
import { parseLines, importOne, startImportJob, verdict, ownSite, type ImportResult, type ImportLine } from '@/lib/crm/bulk-import'
import { q } from '@/lib/crm/db'
import { NO_SITE_STATUSES } from '@/lib/crm/hunt'
import { asCountry } from '@/lib/crm/countries'
import { placesKey } from '@/lib/crm/providers/google-places'
import { runPendingAudits } from '@/lib/crm/audit-runner'

export const maxDuration = 60
export const dynamic = 'force-dynamic'

// Importă o listă lipită (nume + telefon pe rând), câteva firme pe cerere; interfața continuă de la `offset`
export const POST = route(async (req: Request) => {
  const b = await body<{ text?: string; items?: ImportLine[]; country?: string; offset?: number; job_id?: string; google_api_key?: string }>(req)
  const apiKey = str(b.google_api_key, 200)
  if (!placesKey(apiKey)) throw new HttpError(503, 'No Google Places key: add it in the app Settings page or as GOOGLE_PLACES_API_KEY in Vercel.')
  // lista deja citită (de Claude, la „Analizează”) sau text simplu, rând cu rând
  const lines: ImportLine[] = Array.isArray(b.items) && b.items.length
    ? b.items.slice(0, 100).map(x => ({ name: str(x?.name, 160) || '', phone: str(x?.phone, 40) || null, city: str(x?.city, 80) || null, raw: str(x?.raw, 300) || str(x?.name, 160) || '' })).filter(x => x.name || x.phone)
    : parseLines(String(b.text || ''), 100)
  if (!lines.length) throw new HttpError(400, 'Lipește cel puțin o firmă (nume și telefon pe același rând).')
  const country = asCountry(b.country)
  const offset = int(b.offset, 0, 0, 100)
  const jobId = str(b.job_id, 60) || await startImportJob(lines.length)
  const started = Date.now()
  const results: ImportResult[] = []
  let i = offset
  for (; i < lines.length && Date.now() - started < 35_000; i++) {
    try { const r = await importOne(lines[i], { country, jobId, apiKey }); results.push({ ...r, ...verdict(r, country) }) }
    catch (e) { results.push({ line: lines[i].raw, status: 'skipped', note: e instanceof Error ? e.message.slice(0, 160) : 'eroare' }) }
  }
  // verificăm imediat site-urile firmelor noi (are / nu are site)
  while (Date.now() - started < 48_000) { const r = await runPendingAudits(8); if (!r.remaining || !r.processed.length) break }
  // rezultatul verificării: are site propriu (inclusiv unul găsit în afara Google) sau nu
  const ids = results.map(r => r.id).filter(Boolean) as string[]
  const rows = ids.length ? await q<{ id: string; website_status: string; website_url: string | null }>('SELECT id, website_status, website_url FROM businesses WHERE id = ANY($1)', [ids]) : []
  for (const r of results) {
    const row = rows.find(x => x.id === r.id)
    if (row && row.website_status !== 'UNVERIFIED') {
      r.website = NO_SITE_STATUSES.includes(row.website_status)
        ? (row.website_url && !ownSite(row.website_url) ? row.website_url : null) // păstrăm linkul de Facebook/Booking, ca să apară „doar Facebook”
        : (row.website_url || r.website || 'site găsit')
    }
    Object.assign(r, verdict(r, country))
  }
  return json({ results, offset: i, total: lines.length, done: i >= lines.length, job_id: jobId })
})

// Șterge firmele importate din listă care încă n-au fost contactate (ca să poată fi importate din nou, corect)
export const DELETE = route(async (req: Request) => {
  const country = asCountry(new URL(req.url).searchParams.get('country'))
  const gone = await q<{ id: string }>(`DELETE FROM businesses WHERE country = $1 AND 'import' = ANY(tags) AND stage IN ('new_lead','reviewed','ready_to_contact') AND last_contacted_at IS NULL RETURNING id`, [country])
  return json({ deleted: gone.length })
})
