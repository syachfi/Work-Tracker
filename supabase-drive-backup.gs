/**
 * WorkTrack → Backup otomatis dari Supabase ke Google Drive (Google Apps Script)
 *
 * 5× sehari (± pukul 01.00, 06.00, 12.00, 15.00 dan 21.00 WIB — lihat JAM_BACKUP) script ini
 * mengambil SEMUA data WorkTrack langsung dari database Supabase dan menyimpannya ke folder
 * Google Drive Anda:
 *  - worktrack-backup.json         : file utama, selalu berisi data terbaru.
 *  - worktrack-YYYY-MM-DD-HH.json  : salinan tiap jadwal (HH = jam), disimpan KEEP_DAYS hari.
 *  - folder "attachments"          : salinan file attachment (PDF/gambar). Hanya file baru yang
 *                                    diunduh; file yang sudah dihapus di WorkTrack TETAP disimpan
 *                                    di sini sebagai arsip. Deskripsi tiap file = lokasinya di WorkTrack.
 * Berjalan di server Google — tidak perlu ada yang membuka website.
 * Format file sama dengan Export, jadi bisa dipulihkan lewat ⚙️ Settings → Import.
 *
 * CARA PASANG (sekali saja, ± 5 menit):
 *  1. Buat folder di Google Drive, mis. "WorkTrack Backup". Buka foldernya, salin ID dari URL:
 *       https://drive.google.com/drive/folders/<<INI_ID_FOLDERNYA>>
 *  2. Buka https://script.google.com → "New project". Hapus isi editor, tempel SELURUH file ini.
 *  3. Isi FOLDER_ID di bawah.
 *     Isi juga BACKUP_TOKEN: di website WorkTrack (login sebagai admin) → ⚙️ Settings → Backup →
 *     "🔑 Create backup key" → Copy → tempel di bawah. Dengan ini status backup tampil di website.
 *     Klik 💾 Save.
 *  4. Di toolbar pilih fungsi "pasangJadwal" → klik Run → izinkan akses
 *     (Review permissions → pilih akun → Advanced → Go to project (unsafe) → Allow).
 *     Ini wajar untuk script buatan sendiri. Backup pertama langsung dibuat saat itu juga.
 *  5. Cek folder Drive: harus ada worktrack-backup.json dan worktrack-<tanggal hari ini>-<jam>.json.
 *     Di website: ⚙️ Settings → Backup harus menunjukkan "● Active".
 *
 * ATTACHMENT: butuh Edge Function "attachment-backup" (file supabase/functions/attachment-backup/index.ts,
 * cara pasang ada di atas file itu) dan BACKUP_TOKEN. Tanpa itu, data tetap di-backup, attachment dilewati.
 *
 * Jika backup gagal, Google otomatis mengirim email pemberitahuan ke akun Anda,
 * dan website menampilkan "Backup failed".
 * Untuk menghentikan: jalankan fungsi "hapusJadwal".
 * Setelah mengubah JAM_BACKUP, jalankan "pasangJadwal" lagi agar jadwal lama diganti.
 */

const SUPABASE_URL = 'https://chpxkngvuhrpblcsmkyo.supabase.co';
const SUPABASE_KEY = 'sb_publishable_sVOlHCe58TaO4f5PCntMKQ_mftUZOYZ'; // publishable key (publik, hanya bisa membaca)
const FOLDER_ID = 'GANTI_DENGAN_ID_FOLDER';
const BACKUP_TOKEN = 'GANTI_DENGAN_BACKUP_KEY';   // dari WorkTrack: Settings → Backup → Create backup key (RAHASIA)
const TIMEZONE = 'Asia/Jakarta';            // WIB
const JAM_BACKUP = [1, 6, 12, 15, 21];      // jam-jam backup setiap hari (0–23, WIB)
const KEEP_DAYS = 30;                       // salinan harian lebih lama dari ini dipindah ke Trash
const MAIN_FILE = 'worktrack-backup.json';
const TABLES = ['categories', 'tasks', 'meetings'];
const ATTACH_FOLDER = 'attachments';        // subfolder untuk salinan attachment

// Dijalankan otomatis pada setiap jam di JAM_BACKUP. Hasilnya (berhasil/gagal) dilaporkan ke website.
function backupHarian() {
  let data;
  try {
    data = buatBackup();
  } catch (err) {
    lapor(false, null, String((err && err.message) || err));
    throw err; // supaya Google juga mengirim email pemberitahuan
  }
  // Attachment dibackup terpisah: kalau gagal, backup data tetap dianggap berhasil (catatan dikirim ke website)
  let catatan = null;
  try {
    catatan = backupLampiran();
  } catch (err) {
    catatan = 'Attachments not backed up: ' + String((err && err.message) || err);
    Logger.log(catatan);
  }
  return { terlapor: lapor(true, data, catatan) };
}

// Salin attachment baru dari WorkTrack ke subfolder Drive. Mengembalikan catatan singkat (atau null).
function backupLampiran() {
  if (!BACKUP_TOKEN || BACKUP_TOKEN.indexOf('GANTI_') === 0) return null;
  const folder = DriveApp.getFolderById(FOLDER_ID);
  const sub = folder.getFoldersByName(ATTACH_FOLDER);
  const dir = sub.hasNext() ? sub.next() : folder.createFolder(ATTACH_FOLDER);

  // File yang sudah ada di Drive (lokasi aslinya di WorkTrack disimpan di deskripsi file)
  const have = [];
  const it = dir.getFiles();
  while (it.hasNext()) { const d = it.next().getDescription(); if (d) have.push(d); }

  const res = UrlFetchApp.fetch(SUPABASE_URL + '/functions/v1/attachment-backup', {
    method: 'post',
    contentType: 'application/json',
    headers: { apikey: SUPABASE_KEY },
    payload: JSON.stringify({ token: BACKUP_TOKEN, have: have }),
    muteHttpExceptions: true
  });
  const code = res.getResponseCode();
  if (code === 404) return 'Attachments not backed up: Edge Function "attachment-backup" is not deployed yet.';
  if (code !== 200) throw new Error('HTTP ' + code + ': ' + res.getContentText().slice(0, 200));
  const out = JSON.parse(res.getContentText());

  let saved = 0, failed = 0;
  (out.files || []).forEach(function (f) {
    try {
      const r = UrlFetchApp.fetch(f.url, { muteHttpExceptions: true });
      if (r.getResponseCode() !== 200) throw new Error('HTTP ' + r.getResponseCode());
      const parts = f.path.split('/');               // task/<id>/<acak>_<nama file>
      const name = parts[parts.length - 1].replace(/^[a-z0-9]+_/, '');
      dir.createFile(r.getBlob().setName(parts[0] + ' - ' + name)).setDescription(f.path);
      saved++;
    } catch (e) {
      failed++;
      Logger.log('Gagal menyalin attachment %s: %s', f.path, e);
    }
  });
  Logger.log('Attachment: %s baru disalin, %s gagal, %s menunggu jadwal berikutnya (total di WorkTrack: %s).',
    saved, failed, Math.max(0, (out.missing || 0) - saved - failed), out.total || 0);
  if (failed) return 'Attachments: ' + saved + ' copied, ' + failed + ' failed (will retry next run).';
  return null;
}

// Kirim status backup ke WorkTrack (tabel backup_log). Mengembalikan true jika diterima.
function lapor(ok, data, message) {
  if (!BACKUP_TOKEN || BACKUP_TOKEN.indexOf('GANTI_') === 0) return false;
  try {
    const res = UrlFetchApp.fetch(SUPABASE_URL + '/rest/v1/rpc/log_backup', {
      method: 'post',
      contentType: 'application/json',
      headers: { apikey: SUPABASE_KEY },
      payload: JSON.stringify({
        p_token: BACKUP_TOKEN, p_ok: ok,
        p_tasks: data ? data.tasks.length : null,
        p_meetings: data ? data.meetings.length : null,
        p_categories: data ? data.categories.length : null,
        p_message: message
      }),
      muteHttpExceptions: true
    });
    const code = res.getResponseCode();
    if (code >= 200 && code < 300) return true;
    Logger.log('Status backup tidak diterima WorkTrack (HTTP %s): %s', code, res.getContentText().slice(0, 300));
  } catch (e) {
    Logger.log('Gagal mengirim status backup: %s', e);
  }
  return false;
}

function buatBackup() {
  const folder = DriveApp.getFolderById(FOLDER_ID);
  const data = {};
  TABLES.forEach(function (t) { data[t] = ambilTabel(t); });

  // Pengaman: jangan menimpa backup yang berisi data dengan data kosong
  if (!data.tasks.length && !data.meetings.length) {
    const lama = folder.getFilesByName(MAIN_FILE);
    if (lama.hasNext()) {
      const isiLama = JSON.parse(lama.next().getBlob().getDataAsString());
      if ((isiLama.tasks || []).length || (isiLama.meetings || []).length) {
        throw new Error('Database WorkTrack kosong, padahal backup sebelumnya berisi data. ' +
          'Backup TIDAK ditimpa. Cek website WorkTrack — data mungkin terhapus. ' +
          'Pulihkan lewat Settings → Import memakai file harian terakhir.');
      }
    }
  }

  const content = JSON.stringify(data, null, 2);
  const stamp = Utilities.formatDate(new Date(), TIMEZONE, 'yyyy-MM-dd-HH');
  upsert(folder, MAIN_FILE, content);
  upsert(folder, 'worktrack-' + stamp + '.json', content);
  cleanup(folder);
  Logger.log('Backup OK: %s task, %s meeting, %s kategori → %s',
    data.tasks.length, data.meetings.length, data.categories.length, folder.getName());
  return data;
}

// Ambil semua baris satu tabel (per 1000 baris)
function ambilTabel(table) {
  const out = [];
  for (let offset = 0; ; offset += 1000) {
    const url = SUPABASE_URL + '/rest/v1/' + table + '?select=id,data&order=id&limit=1000&offset=' + offset;
    const res = UrlFetchApp.fetch(url, { headers: { apikey: SUPABASE_KEY }, muteHttpExceptions: true });
    if (res.getResponseCode() !== 200) {
      throw new Error('Gagal membaca tabel ' + table + ' (HTTP ' + res.getResponseCode() + '): ' + res.getContentText().slice(0, 300));
    }
    const rows = JSON.parse(res.getContentText());
    rows.forEach(function (r) { out.push(Object.assign({}, r.data, { id: r.id })); });
    if (rows.length < 1000) return out;
  }
}

function upsert(folder, name, content) {
  const files = folder.getFilesByName(name);
  if (files.hasNext()) files.next().setContent(content);
  else folder.createFile(name, content, 'application/json');
}

function cleanup(folder) {
  const limit = new Date();
  limit.setDate(limit.getDate() - KEEP_DAYS);
  const files = folder.getFiles();
  while (files.hasNext()) {
    const f = files.next();
    const m = f.getName().match(/^worktrack-(\d{4})-(\d{2})-(\d{2})(-\d{2})?\.json$/);
    if (m && new Date(+m[1], +m[2] - 1, +m[3]) < limit) f.setTrashed(true);
  }
}

// Jalankan SEKALI dari editor: memasang semua jadwal + langsung membuat backup pertama
function pasangJadwal() {
  hapusJadwal();
  JAM_BACKUP.forEach(function (jam) {
    ScriptApp.newTrigger('backupHarian').timeBased().everyDays(1).atHour(jam).inTimezone(TIMEZONE).create();
  });
  const hasil = backupHarian();
  Logger.log('Jadwal aktif: backup setiap hari sekitar pukul %s WIB.',
    JAM_BACKUP.map(function (j) { return ('0' + j).slice(-2) + '.00'; }).join(', '));
  if (!hasil.terlapor) {
    throw new Error('Backup BERHASIL disimpan ke Drive dan jadwal sudah aktif, tetapi statusnya belum tampil di website. ' +
      'Cek BACKUP_TOKEN (buat key baru di WorkTrack: Settings → Backup → Create backup key), Save, lalu jalankan pasangJadwal lagi.');
  }
}

// Menghentikan semua jadwal backup
function hapusJadwal() {
  ScriptApp.getProjectTriggers()
    .filter(function (t) { return t.getHandlerFunction() === 'backupHarian'; })
    .forEach(function (t) { ScriptApp.deleteTrigger(t); });
}
