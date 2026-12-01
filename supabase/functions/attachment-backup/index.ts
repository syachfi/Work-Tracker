// WorkTrack → Edge Function "attachment-backup"
//
// Dipanggil oleh script backup Google Drive (supabase-drive-backup.gs). Dengan backup key,
// fungsi ini mengembalikan daftar attachment beserta link unduh sementara (berlaku 1 jam)
// untuk file yang belum ada di Drive. Kunci rahasia Supabase tetap di server Supabase,
// tidak perlu ditaruh di Apps Script.
//
// CARA PASANG (sekali): Supabase Dashboard → Edge Functions → Deploy a new function →
//   Via Editor → beri nama: attachment-backup → tempel SELURUH file ini → Deploy.
//   Lalu buka fungsi itu → Details/Settings → MATIKAN "Verify JWT" (Enforce JWT verification) → Save.
//   (Aman: fungsi ini sendiri menolak permintaan tanpa backup key yang benar.)

import { createClient } from 'jsr:@supabase/supabase-js@2';

const BUCKET = 'attachments';
const MAX_PER_CALL = 200; // sisa file diambil pada jadwal backup berikutnya

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

Deno.serve(async (req) => {
  if (req.method !== 'POST') return json({ error: 'Use POST.' }, 405);

  let body: { token?: unknown; have?: unknown } = {};
  try { body = await req.json(); } catch { /* ditangani di bawah */ }
  const token = typeof body.token === 'string' ? body.token : '';
  if (token.length < 32) return json({ error: 'Invalid backup key.' }, 401);
  const have = new Set(Array.isArray(body.have) ? body.have.filter((x) => typeof x === 'string') : []);

  const sb = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  const { data: files, error } = await sb.rpc('backup_attachment_list', { p_token: token });
  if (error) return json({ error: error.message }, error.code === '42501' ? 401 : 500);

  const all = (files ?? []) as { name: string; size: number; created_at: string }[];
  const missing = all.filter((f) => !have.has(f.name));
  const batch = missing.slice(0, MAX_PER_CALL);

  const out: { path: string; size: number; url: string }[] = [];
  for (let i = 0; i < batch.length; i += 100) {
    const chunk = batch.slice(i, i + 100);
    const { data: signed, error: e2 } = await sb.storage.from(BUCKET).createSignedUrls(chunk.map((f) => f.name), 3600);
    if (e2) return json({ error: e2.message }, 500);
    (signed ?? []).forEach((s, j) => {
      if (s.signedUrl) out.push({ path: chunk[j].name, size: chunk[j].size, url: s.signedUrl });
    });
  }

  return json({ total: all.length, missing: missing.length, files: out });
});
