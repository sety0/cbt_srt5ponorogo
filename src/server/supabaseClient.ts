import { db } from './db.ts';

export interface SupabaseStoredConfig {
  id: number;
  supabase_url: string;
  supabase_anon_key: string;
  supabase_service_key: string;
  storage_bucket: string;
  is_enabled: number;
  last_tested_at: string | null;
  last_status: string;
  last_message: string;
  updated_at: string;
}

export interface EffectiveSupabaseConfig {
  supabase_url: string;
  supabase_anon_key: string;
  supabase_service_key: string;
  storage_bucket: string;
  is_enabled: boolean;
  source: 'env' | 'admin_db' | 'mixed' | 'unconfigured';
  last_tested_at: string | null;
  last_status: string;
  last_message: string;
}

export const CBT_TABLES = [
  'institution_settings',
  'exams',
  'participants',
  'questions',
  'exam_sessions',
  'student_answers',
  'exam_results',
] as const;

let startupHydrated = false;
let lastAutoSyncAt: string | null = null;
let autoPushTimer: ReturnType<typeof setTimeout> | null = null;
let autoPushScheduledAt = 0;
let autoPushInFlight = false;
let autoPushQueued = false;
let pendingFullSync = false;
const dirtyExamIds = new Set<number>();
const dirtyRuntimeSessionIds = new Set<number>();
let consecutiveAutoSyncFailures = 0;
let autoSyncPausedUntil = 0;

export interface AutoPushOptions {
  scope?: 'all' | 'runtime';
  sessionId?: number;
  urgent?: boolean;
}

export function resetSupabaseAutoSyncBackoff(): void {
  consecutiveAutoSyncFailures = 0;
  autoSyncPausedUntil = 0;
}

function isPlaceholderSupabaseValue(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return true;
  const lower = trimmed.toLowerCase();
  if (
    lower.includes('your_project_ref') ||
    lower.includes('your-project-ref') ||
    lower.includes('your_supabase_') ||
    lower.includes('your-supabase-') ||
    lower.includes('<project-ref>') ||
    lower === 'your_anon_key' ||
    lower === 'your_service_role_key' ||
    lower === 'your-anon-key' ||
    lower === 'your-service-role-key'
  ) {
    return true;
  }
  return false;
}

function isValidSupabaseUrl(value: string): boolean {
  if (!value || isPlaceholderSupabaseValue(value)) return false;
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
    const host = parsed.hostname.toLowerCase();
    if (host === 'your_project_ref.supabase.co' || host === 'your-project-ref.supabase.co') {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

function formatSupabaseError(err: unknown): string {
  if (!err) return 'Kesalahan tidak diketahui';
  if (err instanceof Error) {
    const cause = (err as any).cause;
    const causeCode = cause?.code ? `${cause.code}` : '';
    const causeMsg = cause?.message ? `${cause.message}` : '';
    if (err.name === 'TimeoutError' || err.name === 'AbortError') {
      return 'Koneksi ke Supabase timeout (melebihi 10 detik).';
    }
    if (err.message === 'fetch failed') {
      const detail = [causeCode, causeMsg].filter(Boolean).join(': ');
      return detail
        ? `Gagal terhubung ke server Supabase (${detail})`
        : 'Gagal terhubung ke server Supabase (jaringan atau DNS tidak terjangkau).';
    }
    return err.message;
  }
  return String(err);
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs = 10000
): Promise<globalThis.Response> {
  try {
    return await fetch(url, {
      ...init,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    throw new Error(formatSupabaseError(err));
  }
}

export function maskSecret(value: string): string {
  if (!value) return '';
  if (value.length <= 10) return '••••••••';
  return `${value.slice(0, 6)}••••••••${value.slice(-4)}`;
}

function sanitizeConfigCredential(value: string | undefined | null): string {
  const trimmed = (value || '').trim();
  return isPlaceholderSupabaseValue(trimmed) ? '' : trimmed;
}

export function getEffectiveSupabaseConfig(): EffectiveSupabaseConfig {
  const row = db.prepare('SELECT * FROM supabase_config WHERE id = 1').get() as
    | SupabaseStoredConfig
    | undefined;

  const envUrl = sanitizeConfigCredential(process.env.SUPABASE_URL);
  const envAnon = sanitizeConfigCredential(process.env.SUPABASE_ANON_KEY);
  const envService = sanitizeConfigCredential(process.env.SUPABASE_SERVICE_ROLE_KEY);
  const envBucket = sanitizeConfigCredential(process.env.SUPABASE_STORAGE_BUCKET);

  const dbUrl = sanitizeConfigCredential(row?.supabase_url);
  const dbAnon = sanitizeConfigCredential(row?.supabase_anon_key);
  const dbService = sanitizeConfigCredential(row?.supabase_service_key);
  const dbBucket = sanitizeConfigCredential(row?.storage_bucket);

  const supabase_url = (dbUrl || envUrl).replace(/\/+$/, '');
  const supabase_anon_key = dbAnon || envAnon;
  const supabase_service_key = dbService || envService;
  const storage_bucket = dbBucket || envBucket || 'cbt-assets';

  const hasEnv = Boolean(envUrl && (envService || envAnon));
  const hasDb = Boolean(dbUrl && (dbService || dbAnon));

  let source: EffectiveSupabaseConfig['source'] = 'unconfigured';
  if (hasDb && hasEnv) source = 'mixed';
  else if (hasDb) source = 'admin_db';
  else if (hasEnv) source = 'env';

  return {
    supabase_url,
    supabase_anon_key,
    supabase_service_key,
    storage_bucket,
    is_enabled: Boolean(row?.is_enabled && dbUrl) || hasEnv,
    source,
    last_tested_at: row?.last_tested_at || null,
    last_status: row?.last_status || 'unconfigured',
    last_message: row?.last_message || '',
  };
}

export function getSanitizedSupabaseConfig() {
  const cfg = getEffectiveSupabaseConfig();
  return {
    supabase_url: cfg.supabase_url,
    storage_bucket: cfg.storage_bucket,
    is_enabled: cfg.is_enabled,
    source: cfg.source,
    has_anon_key: Boolean(cfg.supabase_anon_key),
    has_service_key: Boolean(cfg.supabase_service_key),
    anon_key_preview: maskSecret(cfg.supabase_anon_key),
    service_key_preview: maskSecret(cfg.supabase_service_key),
    last_tested_at: cfg.last_tested_at,
    last_status: cfg.last_status,
    last_message: cfg.last_message,
    auto_sync_active: Boolean(
      cfg.is_enabled && isValidSupabaseUrl(cfg.supabase_url) && cfg.supabase_service_key
    ),
    startup_hydrated: startupHydrated,
    last_auto_sync_at: lastAutoSyncAt,
  };
}

export async function testSupabaseConnection(override?: {
  supabase_url?: string;
  supabase_anon_key?: string;
  supabase_service_key?: string;
  storage_bucket?: string;
}) {
  const saved = getEffectiveSupabaseConfig();
  const rawOverrideUrl = (override?.supabase_url || '').trim();
  const supabaseUrl = (rawOverrideUrl || saved.supabase_url).replace(/\/+$/, '');
  const serviceKey = sanitizeConfigCredential(override?.supabase_service_key) || saved.supabase_service_key;
  const anonKey = sanitizeConfigCredential(override?.supabase_anon_key) || saved.supabase_anon_key;
  const bucket = sanitizeConfigCredential(override?.storage_bucket) || saved.storage_bucket || 'cbt-assets';
  const apiKey = serviceKey || anonKey;

  if (!supabaseUrl || !apiKey) {
    return {
      ok: false,
      latency_ms: 0,
      message: 'URL Supabase dan Service Role Key / Anon Key wajib diisi terlebih dahulu.',
      tables: CBT_TABLES.map((name) => ({ name, ready: false, detail: 'Belum diuji' })),
      storage_ready: false,
      storage_detail: 'Belum diuji',
    };
  }

  if (!isValidSupabaseUrl(supabaseUrl)) {
    return {
      ok: false,
      latency_ms: 0,
      message: isPlaceholderSupabaseValue(supabaseUrl)
        ? 'URL Supabase masih berupa placeholder contoh. Masukkan URL proyek Supabase asli Anda.'
        : 'Format URL Supabase tidak valid. Pastikan diawali https:// (contoh: https://xyz.supabase.co).',
      tables: CBT_TABLES.map((name) => ({ name, ready: false, detail: 'URL tidak valid' })),
      storage_ready: false,
      storage_detail: 'URL tidak valid',
    };
  }

  const startedAt = Date.now();
  const headers = {
    apikey: apiKey,
    Authorization: `Bearer ${apiKey}`,
    'Content-Type': 'application/json',
  };

  try {
    const tableResults = await Promise.all(
      CBT_TABLES.map(async (tableName) => {
        try {
          const res = await fetchWithTimeout(`${supabaseUrl}/rest/v1/${tableName}?select=id&limit=1`, {
            method: 'GET',
            headers,
          });
          if (res.ok) {
            return {
              name: tableName,
              ready: true,
              reachable: true,
              permissionDenied: false,
              invalidKey: false,
              detail: 'Siap',
            };
          }
          const errJson = await res.json().catch(() => ({}));
          const rawMsg = String(errJson?.message || '');
          const code = String(errJson?.code || '');
          const isPermDenied = code === '42501' || rawMsg.toLowerCase().includes('permission denied');
          const isInvalidKey = res.status === 401 || rawMsg.toLowerCase().includes('invalid api key');
          return {
            name: tableName,
            ready: false,
            reachable: true,
            permissionDenied: isPermDenied,
            invalidKey: isInvalidKey,
            detail: isPermDenied
              ? `Izin tabel ditolak (42501): jalankan GRANT ALL ON ALL TABLES IN SCHEMA public TO service_role;`
              : errJson?.message || `HTTP ${res.status}`,
          };
        } catch (err: any) {
          return {
            name: tableName,
            ready: false,
            reachable: false,
            permissionDenied: false,
            invalidKey: false,
            detail: formatSupabaseError(err),
          };
        }
      })
    );

    let storageReady = false;
    let storageReachable = false;
    let storageDetail = '';
    try {
      const sRes = await fetchWithTimeout(
        `${supabaseUrl}/storage/v1/bucket/${encodeURIComponent(bucket)}`,
        {
          method: 'GET',
          headers,
        }
      );
      storageReachable = true;
      if (sRes.ok) {
        storageReady = true;
        storageDetail = `Bucket "${bucket}" aktif`;
      } else {
        const errJson = await sRes.json().catch(() => ({}));
        storageDetail = errJson?.message || `HTTP ${sRes.status}`;
      }
    } catch (err: any) {
      storageDetail = formatSupabaseError(err);
    }

    const latencyMs = Date.now() - startedAt;
    const anyReachable = tableResults.some((t) => t.reachable) || storageReachable;
    const anyInvalidKey = tableResults.some((t) => t.invalidKey);
    const anyPermissionDenied = tableResults.some((t) => t.permissionDenied);
    const allTablesReady = tableResults.every((t) => t.ready);
    const ok = allTablesReady;

    const message = !anyReachable
      ? tableResults[0]?.detail || 'Gagal terhubung ke server Supabase (jaringan atau DNS tidak terjangkau).'
      : ok
        ? storageReady
          ? `Terhubung ke Supabase (${latencyMs}ms). Seluruh 7 tabel CBT & bucket "${bucket}" siap digunakan.`
          : `Terhubung ke 7 tabel PostgreSQL (${latencyMs}ms), namun bucket "${bucket}" belum ditemukan.`
        : anyInvalidKey
          ? `Kunci API Supabase ditolak (HTTP 401). Periksa kembali URL proyek dan Service Role Secret Key Anda.`
          : anyPermissionDenied
            ? `Tabel sudah ada, namun hak akses role ditolak (42501 permission denied). Salin & jalankan ulang Skrip SQL terbaru (berisi GRANT & POLICY) di Supabase SQL Editor.`
            : `Koneksi mencapai server Supabase (${latencyMs}ms), tetapi ${
                tableResults.filter((t) => !t.ready).length
              } tabel belum tersedia. Jalankan skrip SQL DDL di Supabase SQL Editor.`;

    const sanitizedTables = tableResults.map(({ name, ready, detail }) => ({
      name,
      ready,
      detail,
    }));

    const now = new Date().toISOString();
    db.prepare(
      `UPDATE supabase_config SET last_tested_at = ?, last_status = ?, last_message = ? WHERE id = 1`
    ).run(now, ok ? 'connected' : 'error', message);

    return {
      ok,
      latency_ms: latencyMs,
      message,
      tables: sanitizedTables,
      storage_ready: storageReady,
      storage_detail: storageDetail,
    };
  } catch (err: any) {
    const latencyMs = Date.now() - startedAt;
    const message = `Gagal terhubung ke Supabase: ${err?.message || 'Kesalahan jaringan'}`;
    db.prepare(
      `UPDATE supabase_config SET last_tested_at = ?, last_status = 'error', last_message = ? WHERE id = 1`
    ).run(new Date().toISOString(), message);

    return {
      ok: false,
      latency_ms: latencyMs,
      message,
      tables: CBT_TABLES.map((name) => ({ name, ready: false, detail: 'Timeout / Gagal' })),
      storage_ready: false,
      storage_detail: 'Tidak terjangkau',
    };
  }
}

async function upsertSupabaseTable(
  supabaseUrl: string,
  serviceKey: string,
  tableName: string,
  onConflict: string,
  rows: any[]
): Promise<{ table: string; count: number }> {
  if (rows.length === 0) return { table: tableName, count: 0 };

  const chunkSize = 100;
  for (let i = 0; i < rows.length; i += chunkSize) {
    const chunk = rows.slice(i, i + chunkSize);
    let res = await fetchWithTimeout(
      `${supabaseUrl}/rest/v1/${tableName}?on_conflict=${encodeURIComponent(onConflict)}`,
      {
        method: 'POST',
        headers: {
          apikey: serviceKey,
          Authorization: `Bearer ${serviceKey}`,
          'Content-Type': 'application/json',
          Prefer: 'resolution=merge-duplicates,return=minimal',
        },
        body: JSON.stringify(chunk),
      },
      25000
    );

    if (!res.ok) {
      const errText = await res.text();
      if (
        tableName === 'participants' &&
        res.status === 400 &&
        (errText.includes('gender') || errText.includes('room'))
      ) {
        const legacyChunk = chunk.map(({ gender: _g, room: _r, ...rest }) => rest);
        res = await fetchWithTimeout(
          `${supabaseUrl}/rest/v1/${tableName}?on_conflict=${encodeURIComponent(onConflict)}`,
          {
            method: 'POST',
            headers: {
              apikey: serviceKey,
              Authorization: `Bearer ${serviceKey}`,
              'Content-Type': 'application/json',
              Prefer: 'resolution=merge-duplicates,return=minimal',
            },
            body: JSON.stringify(legacyChunk),
          },
          25000
        );
        if (res.ok) {
          continue;
        }
      }
      if (errText.includes('42501') || errText.toLowerCase().includes('permission denied')) {
        throw new Error(
          `Tabel ${tableName}: Izin ditolak oleh PostgreSQL (42501). Jalankan ulang Skrip SQL terbaru dari halaman Koneksi Supabase (bagian GRANT & POLICY service_role) di Supabase SQL Editor.`
        );
      }
      throw new Error(`Tabel ${tableName}: ${errText || `HTTP ${res.status}`}`);
    }
  }

  return { table: tableName, count: rows.length };
}

export async function deleteSupabaseRows(tableName: string, filterQuery: string): Promise<boolean> {
  const cfg = getEffectiveSupabaseConfig();
  if (!cfg.is_enabled || !isValidSupabaseUrl(cfg.supabase_url) || !cfg.supabase_service_key) {
    return false;
  }

  try {
    const res = await fetchWithTimeout(
      `${cfg.supabase_url}/rest/v1/${tableName}?${filterQuery}`,
      {
        method: 'DELETE',
        headers: {
          apikey: cfg.supabase_service_key,
          Authorization: `Bearer ${cfg.supabase_service_key}`,
        },
      },
      20000
    );
    return res.ok;
  } catch (err) {
    console.log(`[Supabase Auto-Delete] Dilewati sementara untuk ${tableName}:`, formatSupabaseError(err));
    return false;
  }
}

export async function uploadImageToSupabaseStorage(
  filename: string,
  buffer: Buffer,
  contentType: string
): Promise<string | null> {
  const cfg = getEffectiveSupabaseConfig();
  if (!cfg.is_enabled || !isValidSupabaseUrl(cfg.supabase_url) || !cfg.supabase_service_key) {
    return null;
  }

  try {
    const bucket = cfg.storage_bucket || 'cbt-assets';
    const res = await fetchWithTimeout(
      `${cfg.supabase_url}/storage/v1/object/${encodeURIComponent(bucket)}/${encodeURIComponent(filename)}`,
      {
        method: 'POST',
        headers: {
          apikey: cfg.supabase_service_key,
          Authorization: `Bearer ${cfg.supabase_service_key}`,
          'Content-Type': contentType,
          'x-upsert': 'true',
        },
        body: new Uint8Array(buffer),
      }
    );

    if (!res.ok) {
      return null;
    }

    return `${cfg.supabase_url}/storage/v1/object/public/${encodeURIComponent(bucket)}/${encodeURIComponent(filename)}`;
  } catch {
    return null;
  }
}

async function fetchRemoteKeyRows(
  supabaseUrl: string,
  serviceKey: string,
  tableName: string,
  selectCols: string
): Promise<any[]> {
  const allRows: any[] = [];
  const pageSize = 1000;
  let offset = 0;

  while (true) {
    const res = await fetchWithTimeout(
      `${supabaseUrl}/rest/v1/${tableName}?select=${encodeURIComponent(selectCols)}&order=id.asc&limit=${pageSize}&offset=${offset}`,
      {
        method: 'GET',
        headers: {
          apikey: serviceKey,
          Authorization: `Bearer ${serviceKey}`,
        },
      }
    );
    if (!res.ok) {
      return [];
    }
    const page = (await res.json()) as any[];
    allRows.push(...page);
    if (page.length < pageSize) break;
    offset += pageSize;
  }

  return allRows;
}

async function reconcileRemoteTableConflicts(
  supabaseUrl: string,
  serviceKey: string,
  tableName: string,
  selectCols: string,
  localRows: any[],
  getNaturalKey: (row: any) => string
): Promise<void> {
  if (localRows.length === 0) return;

  const remoteRows = await fetchRemoteKeyRows(supabaseUrl, serviceKey, tableName, selectCols);
  if (remoteRows.length === 0) return;

  const localKeyById = new Map<number, string>();
  const localIdByKey = new Map<string, number>();

  for (const row of localRows) {
    const id = Number(row.id);
    const key = getNaturalKey(row);
    localKeyById.set(id, key);
    localIdByKey.set(key, id);
  }

  const conflictIds: number[] = [];
  for (const remote of remoteRows) {
    const remoteId = Number(remote.id);
    const remoteKey = getNaturalKey(remote);

    const expectedKeyForId = localKeyById.get(remoteId);
    const expectedIdForKey = localIdByKey.get(remoteKey);

    if (
      (expectedKeyForId !== undefined && expectedKeyForId !== remoteKey) ||
      (expectedIdForKey !== undefined && expectedIdForKey !== remoteId)
    ) {
      conflictIds.push(remoteId);
    }
  }

  if (conflictIds.length === 0) return;

  for (let i = 0; i < conflictIds.length; i += 100) {
    const batch = conflictIds.slice(i, i + 100);
    const delRes = await fetchWithTimeout(
      `${supabaseUrl}/rest/v1/${tableName}?id=in.(${batch.join(',')})`,
      {
        method: 'DELETE',
        headers: {
          apikey: serviceKey,
          Authorization: `Bearer ${serviceKey}`,
        },
      }
    );
    if (!delRes.ok) {
      const errText = await delRes.text().catch(() => '');
      throw new Error(
        `Gagal menyelesaikan konflik ID pada tabel ${tableName}: ${errText || `HTTP ${delRes.status}`}`
      );
    }
  }
}

async function upsertWithLazyConflictResolution(
  supabaseUrl: string,
  serviceKey: string,
  tableName: string,
  selectCols: string,
  rows: any[],
  getNaturalKey: (row: any) => string
): Promise<{ table: string; count: number }> {
  if (rows.length === 0) return { table: tableName, count: 0 };

  try {
    return await upsertSupabaseTable(supabaseUrl, serviceKey, tableName, 'id', rows);
  } catch (err: any) {
    const msg = String(err?.message || '');
    if (msg.includes('23505') || msg.toLowerCase().includes('duplicate key')) {
      await reconcileRemoteTableConflicts(
        supabaseUrl,
        serviceKey,
        tableName,
        selectCols,
        rows,
        getNaturalKey
      );
      return await upsertSupabaseTable(supabaseUrl, serviceKey, tableName, 'id', rows);
    }
    throw err;
  }
}

function queryRowsBySessionIds(tableName: 'exam_sessions' | 'student_answers' | 'exam_results', sessionIds: number[]) {
  if (sessionIds.length === 0) return [];
  const col = tableName === 'exam_sessions' ? 'id' : 'session_id';
  const results: any[] = [];
  for (let i = 0; i < sessionIds.length; i += 200) {
    const chunk = sessionIds.slice(i, i + 200);
    const placeholders = chunk.map(() => '?').join(',');
    const rows = db.prepare(`SELECT * FROM ${tableName} WHERE ${col} IN (${placeholders})`).all(...chunk);
    results.push(...rows);
  }
  return results;
}

export async function pushRuntimeSessionsToSupabase(sessionIds: number[]) {
  const cfg = getEffectiveSupabaseConfig();
  if (!cfg.supabase_url || !cfg.supabase_service_key || !isValidSupabaseUrl(cfg.supabase_url)) {
    return { ok: false, total_rows: 0 };
  }

  const cleanIds = Array.from(new Set(sessionIds.filter((id) => Number.isInteger(id) && id > 0)));
  if (cleanIds.length === 0) {
    return { ok: true, total_rows: 0 };
  }

  const sessionRows = queryRowsBySessionIds('exam_sessions', cleanIds).map((s: any) => ({
    ...s,
    question_order: JSON.parse(s.question_order || '[]'),
    violation_logs: JSON.parse(s.violation_logs || '[]'),
  }));
  const answerRows = queryRowsBySessionIds('student_answers', cleanIds).map((a: any) => ({
    ...a,
    is_doubtful: Boolean(a.is_doubtful),
  }));
  const resultRows = queryRowsBySessionIds('exam_results', cleanIds);

  try {
    const summary = [
      await upsertWithLazyConflictResolution(
        cfg.supabase_url,
        cfg.supabase_service_key,
        'exam_sessions',
        'id,exam_id,participant_id',
        sessionRows,
        (r) => `${r.exam_id}:${r.participant_id}`
      ),
      await upsertWithLazyConflictResolution(
        cfg.supabase_url,
        cfg.supabase_service_key,
        'student_answers',
        'id,session_id,question_id',
        answerRows,
        (r) => `${r.session_id}:${r.question_id}`
      ),
      await upsertWithLazyConflictResolution(
        cfg.supabase_url,
        cfg.supabase_service_key,
        'exam_results',
        'id,exam_id,participant_id',
        resultRows,
        (r) => `${r.exam_id}:${r.participant_id}`
      ),
    ];

    const totalRows = summary.reduce((acc, s) => acc + s.count, 0);
    const now = new Date().toISOString();
    lastAutoSyncAt = now;
    db.prepare(
      `UPDATE supabase_config SET last_tested_at = ?, last_status = 'connected', last_message = ? WHERE id = 1`
    ).run(now, `Auto-Sync sesi aktif berhasil (${totalRows} baris diperbarui ke Supabase).`);

    return { ok: true, total_rows: totalRows };
  } catch (err: any) {
    const msg = String(err?.message || '');
    // Jika tabel master (exams/participants) belum ada di Supabase, fallback full-push 1 kali
    if (msg.includes('23503') || msg.toLowerCase().includes('foreign key')) {
      return await pushLocalDataToSupabase();
    }
    throw err;
  }
}

async function fetchAllRemoteIds(
  supabaseUrl: string,
  serviceKey: string,
  tableName: string
): Promise<number[]> {
  const ids: number[] = [];
  const pageSize = 1000;
  let offset = 0;
  let expectedTotal: number | null = null;

  while (true) {
    const res = await fetchWithTimeout(
      `${supabaseUrl}/rest/v1/${tableName}?select=id&order=id.asc&limit=${pageSize}&offset=${offset}`,
      {
        method: 'GET',
        headers: {
          apikey: serviceKey,
          Authorization: `Bearer ${serviceKey}`,
          Prefer: 'count=exact',
        },
      },
      20000
    );
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`Gagal memeriksa ID tabel ${tableName}: ${errText || `HTTP ${res.status}`}`);
    }
    const page = (await res.json()) as Array<{ id: number }>;
    if (page.length === 0) break;
    for (const row of page) {
      ids.push(Number(row.id));
    }
    offset += page.length;

    const contentRange = res.headers.get('content-range') || '';
    const totalMatch = contentRange.match(/\/(\d+)$/);
    if (totalMatch) {
      expectedTotal = Number(totalMatch[1]);
      if (offset >= expectedTotal) break;
    } else if (page.length < pageSize) {
      break;
    }
  }

  if (expectedTotal !== null && ids.length < expectedTotal) {
    throw new Error(
      `Data ID tabel ${tableName} tidak lengkap (${ids.length}/${expectedTotal}).`
    );
  }

  return ids;
}

async function pruneRemoteTableExtraIds(
  supabaseUrl: string,
  serviceKey: string,
  tableName: string,
  localRows: Array<{ id: number }>
): Promise<number> {
  const remoteIds = await fetchAllRemoteIds(supabaseUrl, serviceKey, tableName);
  const localIdSet = new Set(localRows.map((r) => Number(r.id)));
  const staleIds = remoteIds.filter((id) => !localIdSet.has(id));
  if (staleIds.length === 0) return 0;

  for (let i = 0; i < staleIds.length; i += 100) {
    const batch = staleIds.slice(i, i + 100);
    const delRes = await fetchWithTimeout(
      `${supabaseUrl}/rest/v1/${tableName}?id=in.(${batch.join(',')})`,
      {
        method: 'DELETE',
        headers: {
          apikey: serviceKey,
          Authorization: `Bearer ${serviceKey}`,
        },
      },
      20000
    );
    if (!delRes.ok) {
      const errText = await delRes.text().catch(() => '');
      throw new Error(
        `Gagal membersihkan data lama di tabel ${tableName}: ${errText || `HTTP ${delRes.status}`}`
      );
    }
  }

  return staleIds.length;
}

async function fetchRemoteTableExactCount(
  supabaseUrl: string,
  serviceKey: string,
  tableName: string
): Promise<number> {
  const res = await fetchWithTimeout(
    `${supabaseUrl}/rest/v1/${tableName}?select=id&limit=1`,
    {
      method: 'GET',
      headers: {
        apikey: serviceKey,
        Authorization: `Bearer ${serviceKey}`,
        Prefer: 'count=exact',
      },
    },
    15000
  );
  if (!res.ok) return -1;
  const contentRange = res.headers.get('content-range') || '';
  const totalMatch = contentRange.match(/\/(\d+)$/);
  return totalMatch ? Number(totalMatch[1]) : -1;
}

export async function pushLocalDataToSupabase(options?: { pruneRemoteDeleted?: boolean }) {
  const cfg = getEffectiveSupabaseConfig();
  if (!cfg.supabase_url || !cfg.supabase_service_key) {
    throw new Error(
      'URL Supabase dan Service Role Key wajib dikonfigurasi untuk melakukan Push sinkronisasi tabel.'
    );
  }
  if (!isValidSupabaseUrl(cfg.supabase_url)) {
    throw new Error(
      'Format URL Supabase tidak valid. Pastikan diawali https:// (contoh: https://xyz.supabase.co).'
    );
  }

  const institutionRows = db.prepare('SELECT * FROM institution_settings').all();
  const examRows = db
    .prepare('SELECT * FROM exams')
    .all()
    .map((e: any) => ({
      ...e,
      is_active: Boolean(e.is_active),
      randomize_questions: Boolean(e.randomize_questions),
      show_result_to_student: Boolean(e.show_result_to_student),
    }));
  const participantRows = db
    .prepare('SELECT * FROM participants')
    .all()
    .map((p: any) => ({
      ...p,
      is_active: Boolean(p.is_active),
    }));
  const questionRows = db.prepare('SELECT * FROM questions').all() as Array<{ id: number }>;
  const sessionRows = db
    .prepare('SELECT * FROM exam_sessions')
    .all()
    .map((s: any) => ({
      ...s,
      question_order: JSON.parse(s.question_order || '[]'),
      violation_logs: JSON.parse(s.violation_logs || '[]'),
    }));
  const answerRows = db
    .prepare('SELECT * FROM student_answers')
    .all()
    .map((a: any) => ({
      ...a,
      is_doubtful: Boolean(a.is_doubtful),
    })) as Array<{ id: number }>;
  const resultRows = db.prepare('SELECT * FROM exam_results').all() as Array<{ id: number }>;

  const summary = [
    await upsertSupabaseTable(
      cfg.supabase_url,
      cfg.supabase_service_key,
      'institution_settings',
      'id',
      institutionRows
    ),
    await upsertSupabaseTable(cfg.supabase_url, cfg.supabase_service_key, 'exams', 'id', examRows),
    await upsertWithLazyConflictResolution(
      cfg.supabase_url,
      cfg.supabase_service_key,
      'participants',
      'id,exam_number',
      participantRows,
      (r) => String(r.exam_number || '')
    ),
    await upsertSupabaseTable(
      cfg.supabase_url,
      cfg.supabase_service_key,
      'questions',
      'id',
      questionRows
    ),
    await upsertWithLazyConflictResolution(
      cfg.supabase_url,
      cfg.supabase_service_key,
      'exam_sessions',
      'id,exam_id,participant_id',
      sessionRows,
      (r) => `${r.exam_id}:${r.participant_id}`
    ),
    await upsertWithLazyConflictResolution(
      cfg.supabase_url,
      cfg.supabase_service_key,
      'student_answers',
      'id,session_id,question_id',
      answerRows,
      (r) => `${r.session_id}:${r.question_id}`
    ),
    await upsertWithLazyConflictResolution(
      cfg.supabase_url,
      cfg.supabase_service_key,
      'exam_results',
      'id,exam_id,participant_id',
      resultRows,
      (r) => `${r.exam_id}:${r.participant_id}`
    ),
  ];

  let prunedRows = 0;
  if (options?.pruneRemoteDeleted) {
    prunedRows += await pruneRemoteTableExtraIds(
      cfg.supabase_url,
      cfg.supabase_service_key,
      'exam_results',
      resultRows
    );
    prunedRows += await pruneRemoteTableExtraIds(
      cfg.supabase_url,
      cfg.supabase_service_key,
      'student_answers',
      answerRows
    );
    prunedRows += await pruneRemoteTableExtraIds(
      cfg.supabase_url,
      cfg.supabase_service_key,
      'exam_sessions',
      sessionRows
    );
    prunedRows += await pruneRemoteTableExtraIds(
      cfg.supabase_url,
      cfg.supabase_service_key,
      'questions',
      questionRows
    );
    prunedRows += await pruneRemoteTableExtraIds(
      cfg.supabase_url,
      cfg.supabase_service_key,
      'participants',
      participantRows
    );
    prunedRows += await pruneRemoteTableExtraIds(
      cfg.supabase_url,
      cfg.supabase_service_key,
      'exams',
      examRows
    );
  }

  const [remoteExams, remoteParticipants, remoteQuestions, remoteResults] = await Promise.all([
    fetchRemoteTableExactCount(cfg.supabase_url, cfg.supabase_service_key, 'exams'),
    fetchRemoteTableExactCount(cfg.supabase_url, cfg.supabase_service_key, 'participants'),
    fetchRemoteTableExactCount(cfg.supabase_url, cfg.supabase_service_key, 'questions'),
    fetchRemoteTableExactCount(cfg.supabase_url, cfg.supabase_service_key, 'exam_results'),
  ]);

  const counts = {
    institution_settings: institutionRows.length,
    exams: examRows.length,
    participants: participantRows.length,
    questions: questionRows.length,
    exam_sessions: sessionRows.length,
    student_answers: answerRows.length,
    exam_results: resultRows.length,
  };

  const remote_counts = {
    exams: remoteExams >= 0 ? remoteExams : examRows.length,
    participants: remoteParticipants >= 0 ? remoteParticipants : participantRows.length,
    questions: remoteQuestions >= 0 ? remoteQuestions : questionRows.length,
    exam_results: remoteResults >= 0 ? remoteResults : resultRows.length,
  };

  const totalRows = summary.reduce((acc, s) => acc + s.count, 0);
  const now = new Date().toISOString();
  lastAutoSyncAt = now;
  db.prepare(
    `UPDATE supabase_config SET last_tested_at = ?, last_status = 'connected', last_message = ? WHERE id = 1`
  ).run(
    now,
    `Sinkronisasi Push berhasil (${counts.exams} ujian, ${counts.participants} peserta, ${counts.questions} soal, ${counts.exam_results} hasil dikirim ke Supabase).`
  );

  return { ok: true, summary, total_rows: totalRows, pruned_rows: prunedRows, counts, remote_counts };
}

function syncSqliteSequence(tableName: string) {
  try {
    const row = db.prepare(`SELECT COALESCE(MAX(id), 0) AS max_id FROM ${tableName}`).get() as {
      max_id: number;
    };
    const exists = db
      .prepare('SELECT 1 FROM sqlite_sequence WHERE name = ?')
      .get(tableName);
    if (exists) {
      db.prepare('UPDATE sqlite_sequence SET seq = ? WHERE name = ?').run(row.max_id, tableName);
    } else if (row.max_id > 0) {
      db.prepare('INSERT INTO sqlite_sequence (name, seq) VALUES (?, ?)').run(
        tableName,
        row.max_id
      );
    }
  } catch {
    // sqlite_sequence might not exist yet if no autoincrement insert ran
  }
}

export async function pullMasterDataFromSupabase(options?: { replaceLocalIfHasData?: boolean }) {
  const cfg = getEffectiveSupabaseConfig();
  if (!cfg.supabase_url || !cfg.supabase_service_key) {
    throw new Error(
      'URL Supabase dan Service Role Key wajib dikonfigurasi untuk menarik data dari Supabase.'
    );
  }
  if (!isValidSupabaseUrl(cfg.supabase_url)) {
    throw new Error(
      'Format URL Supabase tidak valid. Pastikan diawali https:// (contoh: https://xyz.supabase.co).'
    );
  }

  const headers = {
    apikey: cfg.supabase_service_key,
    Authorization: `Bearer ${cfg.supabase_service_key}`,
  };

  const fetchTable = async (name: string) => {
    const allRows: any[] = [];
    const seenIds = new Set<number>();
    const pageSize = 500;
    let lastId: number | null = null;
    let expectedTotal: number | null = null;

    while (true) {
      const filterPart = lastId !== null ? `&id=gt.${lastId}` : '';
      const url = `${cfg.supabase_url}/rest/v1/${name}?select=*${filterPart}&order=id.asc&limit=${pageSize}`;

      let res: globalThis.Response | null = null;
      let lastErr: unknown = null;
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          res = await fetchWithTimeout(
            url,
            {
              headers: {
                ...headers,
                ...(lastId === null ? { Prefer: 'count=exact' } : {}),
              },
            },
            30000
          );
          if (res.ok || res.status < 500) break;
          lastErr = new Error(`HTTP ${res.status}`);
        } catch (err) {
          lastErr = err;
        }
        await new Promise((resolve) => setTimeout(resolve, 400));
      }

      if (!res) {
        throw new Error(`Gagal menarik tabel ${name}: ${formatSupabaseError(lastErr)}`);
      }
      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        if (errText.includes('42501') || errText.toLowerCase().includes('permission denied')) {
          throw new Error(
            `Tabel ${name}: Izin ditolak oleh PostgreSQL (42501). Jalankan ulang Skrip SQL terbaru (bagian GRANT & POLICY service_role) di Supabase SQL Editor.`
          );
        }
        throw new Error(`Gagal menarik tabel ${name}: ${errText || `HTTP ${res.status}`}`);
      }

      if (lastId === null) {
        const contentRange = res.headers.get('content-range') || '';
        const totalMatch = contentRange.match(/\/(\d+)$/);
        if (totalMatch) {
          expectedTotal = Number(totalMatch[1]);
        }
      }

      const batch = (await res.json()) as any[];
      if (batch.length === 0) break;

      for (const row of batch) {
        const rowId = Number(row.id);
        if (Number.isFinite(rowId)) {
          if (seenIds.has(rowId)) continue;
          seenIds.add(rowId);
          lastId = lastId === null ? rowId : Math.max(lastId, rowId);
        }
        allRows.push(row);
      }

      if (batch.length < pageSize) {
        break;
      }
      if (expectedTotal !== null && allRows.length >= expectedTotal) {
        break;
      }
    }

    if (expectedTotal !== null && allRows.length < expectedTotal) {
      throw new Error(
        `Penarikan tabel ${name} tidak lengkap (${allRows.length} dari ${expectedTotal} baris). Coba tarik ulang.`
      );
    }

    return allRows;
  };

  const [institutions, exams, participants, questions, sessions, answers, results] =
    await Promise.all([
      fetchTable('institution_settings'),
      fetchTable('exams'),
      fetchTable('participants'),
      fetchTable('questions'),
      fetchTable('exam_sessions'),
      fetchTable('student_answers'),
      fetchTable('exam_results'),
    ]);

  const supabaseHasData =
    institutions.length > 0 ||
    exams.length > 0 ||
    participants.length > 0 ||
    questions.length > 0;

  const shouldReplace = Boolean(options?.replaceLocalIfHasData) && supabaseHasData;

  const tx = db.transaction(() => {
    if (shouldReplace) {
      db.prepare('DELETE FROM exam_results').run();
      db.prepare('DELETE FROM student_answers').run();
      db.prepare('DELETE FROM exam_sessions').run();
      db.prepare('DELETE FROM questions').run();
      db.prepare('DELETE FROM participants').run();
      db.prepare('DELETE FROM exams').run();
    }

    if (institutions.length > 0) {
      const inst = institutions[0];
      db.prepare(`
        UPDATE institution_settings
        SET school_name = ?, logo_url = ?, academic_year = ?, exam_event_name = ?, default_kkm = ?, proctor_pin = ?, updated_at = ?
        WHERE id = (SELECT id FROM institution_settings LIMIT 1)
      `).run(
        inst.school_name,
        inst.logo_url || '',
        inst.academic_year,
        inst.exam_event_name,
        Number(inst.default_kkm ?? 75),
        inst.proctor_pin || '202611',
        new Date().toISOString()
      );
    }

    for (const ex of exams) {
      db.prepare(`
        INSERT INTO exams (id, title, subject_name, exam_token, duration_minutes, kkm, status, is_active, randomize_questions, show_result_to_student, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          title = excluded.title,
          subject_name = excluded.subject_name,
          exam_token = excluded.exam_token,
          duration_minutes = excluded.duration_minutes,
          kkm = excluded.kkm,
          status = excluded.status,
          is_active = excluded.is_active,
          randomize_questions = excluded.randomize_questions,
          show_result_to_student = excluded.show_result_to_student
      `).run(
        ex.id,
        ex.title,
        ex.subject_name,
        ex.exam_token || '',
        ex.duration_minutes,
        ex.kkm,
        ex.status || (ex.is_active ? 'Aktif' : 'Draft'),
        ex.is_active ? 1 : 0,
        ex.randomize_questions ? 1 : 0,
        ex.show_result_to_student ? 1 : 0,
        ex.created_at || new Date().toISOString()
      );
    }

    for (const p of participants) {
      db.prepare('DELETE FROM participants WHERE id = ? AND exam_number != ?').run(
        p.id,
        p.exam_number
      );
      db.prepare(`
        INSERT INTO participants (id, exam_number, full_name, gender, room, class_name, is_active, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(exam_number) DO UPDATE SET
          full_name = excluded.full_name,
          gender = excluded.gender,
          room = excluded.room,
          class_name = excluded.class_name,
          is_active = excluded.is_active
      `).run(
        p.id,
        p.exam_number,
        p.full_name,
        p.gender || '',
        p.room || '',
        p.class_name,
        p.is_active ? 1 : 0,
        p.created_at || new Date().toISOString()
      );
    }

    const examIds = new Set(
      (db.prepare('SELECT id FROM exams').all() as Array<{ id: number }>).map((r) => r.id)
    );
    const participantIds = new Set(
      (db.prepare('SELECT id FROM participants').all() as Array<{ id: number }>).map((r) => r.id)
    );

    let skippedOrphanQuestions = 0;
    for (const q of questions) {
      if (!examIds.has(Number(q.exam_id))) {
        skippedOrphanQuestions += 1;
        continue;
      }
      const rawAns = String(q.correct_answer || 'A').toUpperCase();
      const safeAns = ['A', 'B', 'C', 'D', 'E'].includes(rawAns) ? rawAns : 'A';
      db.prepare(`
        INSERT INTO questions (
          id, exam_id, question_number, question_text, image_url,
          option_a, option_b, option_c, option_d, option_e,
          option_a_image, option_b_image, option_c_image, option_d_image, option_e_image,
          correct_answer, score_weight
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          exam_id = excluded.exam_id,
          question_number = excluded.question_number,
          question_text = excluded.question_text,
          image_url = excluded.image_url,
          option_a = excluded.option_a,
          option_b = excluded.option_b,
          option_c = excluded.option_c,
          option_d = excluded.option_d,
          option_e = excluded.option_e,
          option_a_image = excluded.option_a_image,
          option_b_image = excluded.option_b_image,
          option_c_image = excluded.option_c_image,
          option_d_image = excluded.option_d_image,
          option_e_image = excluded.option_e_image,
          correct_answer = excluded.correct_answer,
          score_weight = excluded.score_weight
      `).run(
        q.id,
        q.exam_id,
        Number(q.question_number) > 0 ? Number(q.question_number) : 1,
        typeof q.question_text === 'string' && q.question_text.trim() ? q.question_text : '-',
        q.image_url || null,
        typeof q.option_a === 'string' && q.option_a.trim() ? q.option_a : '-',
        typeof q.option_b === 'string' && q.option_b.trim() ? q.option_b : '-',
        typeof q.option_c === 'string' && q.option_c.trim() ? q.option_c : '-',
        typeof q.option_d === 'string' && q.option_d.trim() ? q.option_d : '-',
        typeof q.option_e === 'string' && q.option_e.trim() ? q.option_e : '-',
        q.option_a_image || null,
        q.option_b_image || null,
        q.option_c_image || null,
        q.option_d_image || null,
        q.option_e_image || null,
        safeAns,
        Number(q.score_weight) > 0 ? Number(q.score_weight) : 1
      );
    }

    const questionIds = new Set(
      (db.prepare('SELECT id FROM questions').all() as Array<{ id: number }>).map((r) => r.id)
    );

    for (const s of sessions) {
      if (!examIds.has(Number(s.exam_id)) || !participantIds.has(Number(s.participant_id))) {
        continue;
      }
      db.prepare(
        'DELETE FROM exam_sessions WHERE id = ? AND (exam_id != ? OR participant_id != ?)'
      ).run(s.id, s.exam_id, s.participant_id);
      db.prepare(`
        INSERT INTO exam_sessions (
          id, exam_id, participant_id, question_order, start_time, end_time,
          status, violations_count, violation_logs, last_synced_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(exam_id, participant_id) DO UPDATE SET
          question_order = excluded.question_order,
          start_time = excluded.start_time,
          end_time = excluded.end_time,
          status = excluded.status,
          violations_count = excluded.violations_count,
          violation_logs = excluded.violation_logs,
          last_synced_at = excluded.last_synced_at
      `).run(
        s.id,
        s.exam_id,
        s.participant_id,
        typeof s.question_order === 'string'
          ? s.question_order
          : JSON.stringify(s.question_order || []),
        s.start_time,
        s.end_time,
        s.status || 'in_progress',
        s.violations_count ?? 0,
        typeof s.violation_logs === 'string'
          ? s.violation_logs
          : JSON.stringify(s.violation_logs || []),
        s.last_synced_at || new Date().toISOString()
      );
    }

    const sessionIds = new Set(
      (db.prepare('SELECT id FROM exam_sessions').all() as Array<{ id: number }>).map((r) => r.id)
    );

    for (const a of answers) {
      if (!sessionIds.has(Number(a.session_id)) || !questionIds.has(Number(a.question_id))) {
        continue;
      }
      db.prepare(
        'DELETE FROM student_answers WHERE id = ? AND (session_id != ? OR question_id != ?)'
      ).run(a.id, a.session_id, a.question_id);
      db.prepare(`
        INSERT INTO student_answers (id, session_id, question_id, selected_option, is_doubtful, updated_at)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(session_id, question_id) DO UPDATE SET
          selected_option = excluded.selected_option,
          is_doubtful = excluded.is_doubtful,
          updated_at = excluded.updated_at
      `).run(
        a.id,
        a.session_id,
        a.question_id,
        a.selected_option || null,
        a.is_doubtful ? 1 : 0,
        a.updated_at || new Date().toISOString()
      );
    }

    for (const r of results) {
      if (!examIds.has(Number(r.exam_id)) || !participantIds.has(Number(r.participant_id))) {
        continue;
      }
      db.prepare(
        'DELETE FROM exam_results WHERE id = ? AND (exam_id != ? OR participant_id != ?)'
      ).run(r.id, r.exam_id, r.participant_id);
      db.prepare(`
        INSERT INTO exam_results (
          id, exam_id, participant_id, session_id,
          total_correct, total_wrong, total_empty, final_score, passing_status, completed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(exam_id, participant_id) DO UPDATE SET
          session_id = excluded.session_id,
          total_correct = excluded.total_correct,
          total_wrong = excluded.total_wrong,
          total_empty = excluded.total_empty,
          final_score = excluded.final_score,
          passing_status = excluded.passing_status,
          completed_at = excluded.completed_at
      `).run(
        r.id,
        r.exam_id,
        r.participant_id,
        sessionIds.has(Number(r.session_id)) ? r.session_id : null,
        r.total_correct ?? 0,
        r.total_wrong ?? 0,
        r.total_empty ?? 0,
        r.final_score ?? 0,
        r.passing_status || 'Belum Lulus',
        r.completed_at || new Date().toISOString()
      );
    }

    syncSqliteSequence('exams');
    syncSqliteSequence('participants');
    syncSqliteSequence('questions');
    syncSqliteSequence('exam_sessions');
    syncSqliteSequence('student_answers');
    syncSqliteSequence('exam_results');
    return {
      skippedOrphanQuestions,
    };
  });

  const txMeta = tx();
  const insertedQuestionsCount = questions.length - txMeta.skippedOrphanQuestions;

  const now = new Date().toISOString();
  lastAutoSyncAt = now;
  db.prepare(
    `UPDATE supabase_config SET last_tested_at = ?, last_status = 'connected', last_message = ? WHERE id = 1`
  ).run(
    now,
    supabaseHasData
      ? `Berhasil memuat ${exams.length} ujian, ${participants.length} peserta, ${insertedQuestionsCount} soal dari Supabase.`
      : 'Terhubung ke Supabase (database cloud masih kosong, siap menerima data).'
  );

  return {
    ok: true,
    supabase_has_data: supabaseHasData,
    skipped_orphan_questions: txMeta.skippedOrphanQuestions,
    pulled: {
      institution_settings: institutions.length,
      exams: exams.length,
      participants: participants.length,
      questions: insertedQuestionsCount,
      remote_questions: questions.length,
      exam_sessions: sessions.length,
      student_answers: answers.length,
      exam_results: results.length,
    },
  };
}

export async function hydrateFromSupabaseOnStartup(): Promise<void> {
  const cfg = getEffectiveSupabaseConfig();
  if (!cfg.is_enabled || !isValidSupabaseUrl(cfg.supabase_url) || !cfg.supabase_service_key) {
    return;
  }

  try {
    const res = await pullMasterDataFromSupabase({ replaceLocalIfHasData: true });
    startupHydrated = true;
    resetSupabaseAutoSyncBackoff();
    if (res.supabase_has_data) {
      console.log(
        `[Supabase Startup Sync] Berhasil memulihkan ${res.pulled.exams} ujian, ${res.pulled.participants} peserta, ${res.pulled.questions} soal, ${res.pulled.exam_results} hasil.`
      );
    } else {
      console.log('[Supabase Startup Sync] Terhubung ke Supabase (tabel cloud masih kosong).');
    }
  } catch (err: any) {
    const message = formatSupabaseError(err);
    db.prepare(
      `UPDATE supabase_config SET last_tested_at = ?, last_status = 'error', last_message = ? WHERE id = 1`
    ).run(new Date().toISOString(), message);
    console.log('[Supabase Startup Sync] Menggunakan database lokal SQLite:', message);
  }
}

export async function syncExamPackageToSupabaseNow(
  examId: number,
  options?: { replaceExistingQuestions?: boolean }
): Promise<{ ok: boolean; skipped?: boolean; message?: string }> {
  const cfg = getEffectiveSupabaseConfig();
  if (!cfg.is_enabled || !isValidSupabaseUrl(cfg.supabase_url) || !cfg.supabase_service_key) {
    return { ok: false, skipped: true, message: 'Sinkronisasi Supabase belum diaktifkan.' };
  }

  try {
    const exam = db.prepare('SELECT * FROM exams WHERE id = ?').get(examId) as any;
    if (!exam) {
      return { ok: false, message: 'Paket ujian tidak ditemukan di lokal.' };
    }

    const examPayload = [
      {
        ...exam,
        is_active: Boolean(exam.is_active),
        randomize_questions: Boolean(exam.randomize_questions),
        show_result_to_student: Boolean(exam.show_result_to_student),
      },
    ];
    const questionRows = db
      .prepare('SELECT * FROM questions WHERE exam_id = ? ORDER BY id ASC')
      .all(examId) as Array<{ id: number }>;

    await upsertSupabaseTable(cfg.supabase_url, cfg.supabase_service_key, 'exams', 'id', examPayload);
    if (questionRows.length > 0) {
      await upsertSupabaseTable(
        cfg.supabase_url,
        cfg.supabase_service_key,
        'questions',
        'id',
        questionRows
      );
    }

    if (options?.replaceExistingQuestions) {
      const localIds = questionRows.map((q) => Number(q.id)).filter((id) => Number.isInteger(id));
      const filter =
        localIds.length > 0
          ? `exam_id=eq.${examId}&id=not.in.(${localIds.join(',')})`
          : `exam_id=eq.${examId}`;
      await deleteSupabaseRows('questions', filter);
    }

    dirtyExamIds.delete(examId);
    resetSupabaseAutoSyncBackoff();
    const now = new Date().toISOString();
    lastAutoSyncAt = now;
    db.prepare(
      `UPDATE supabase_config SET last_tested_at = ?, last_status = 'connected', last_message = ? WHERE id = 1`
    ).run(
      now,
      `Tersinkron otomatis ke Supabase (${questionRows.length} soal pada paket "${exam.subject_name}").`
    );
    return { ok: true };
  } catch (err: any) {
    dirtyExamIds.add(examId);
    const message = formatSupabaseError(err);
    triggerAutoPushToSupabase();
    return { ok: false, message };
  }
}

export async function syncParticipantsToSupabaseNow(): Promise<{
  ok: boolean;
  skipped?: boolean;
  message?: string;
}> {
  const cfg = getEffectiveSupabaseConfig();
  if (!cfg.is_enabled || !isValidSupabaseUrl(cfg.supabase_url) || !cfg.supabase_service_key) {
    return { ok: false, skipped: true, message: 'Sinkronisasi Supabase belum diaktifkan.' };
  }

  try {
    const participantRows = db
      .prepare('SELECT * FROM participants')
      .all()
      .map((p: any) => ({
        ...p,
        is_active: Boolean(p.is_active),
      }));

    await upsertWithLazyConflictResolution(
      cfg.supabase_url,
      cfg.supabase_service_key,
      'participants',
      'id,exam_number',
      participantRows,
      (r) => String(r.exam_number || '')
    );

    resetSupabaseAutoSyncBackoff();
    lastAutoSyncAt = new Date().toISOString();
    return { ok: true };
  } catch (err: any) {
    pendingFullSync = true;
    triggerAutoPushToSupabase();
    return { ok: false, message: formatSupabaseError(err) };
  }
}

export async function flushPendingLocalChangesBeforePull(): Promise<{
  flushed_exams: number;
  flushed_full: boolean;
}> {
  const cfg = getEffectiveSupabaseConfig();
  if (!cfg.is_enabled || !isValidSupabaseUrl(cfg.supabase_url) || !cfg.supabase_service_key) {
    return { flushed_exams: 0, flushed_full: false };
  }

  let flushedExams = 0;
  let flushedFull = false;

  if (dirtyExamIds.size > 0) {
    for (const examId of Array.from(dirtyExamIds)) {
      const res = await syncExamPackageToSupabaseNow(examId);
      if (res.ok) {
        flushedExams += 1;
      } else {
        throw new Error(
          `Ada soal lokal yang belum berhasil dikirim ke Supabase (${res.message || 'kesalahan jaringan'}). Kirim/Push dahulu sebelum menarik data agar soal baru tidak tertimpa.`
        );
      }
    }
  }

  if (pendingFullSync) {
    await pushLocalDataToSupabase({ pruneRemoteDeleted: false });
    pendingFullSync = false;
    flushedFull = true;
  } else if (dirtyRuntimeSessionIds.size > 0) {
    const ids = Array.from(dirtyRuntimeSessionIds);
    await pushRuntimeSessionsToSupabase(ids);
    dirtyRuntimeSessionIds.clear();
  }

  return { flushed_exams: flushedExams, flushed_full: flushedFull };
}

async function flushAutoPushQueue() {
  if (autoPushInFlight) {
    autoPushQueued = true;
    return;
  }
  const cfg = getEffectiveSupabaseConfig();
  if (!cfg.is_enabled || !isValidSupabaseUrl(cfg.supabase_url) || !cfg.supabase_service_key) {
    return;
  }
  if (Date.now() < autoSyncPausedUntil) {
    const remaining = Math.max(500, autoSyncPausedUntil - Date.now() + 250);
    scheduleAutoPushTimer(remaining);
    return;
  }

  const shouldFull = pendingFullSync;
  const examIdsToSync = Array.from(dirtyExamIds);
  const runtimeIds = Array.from(dirtyRuntimeSessionIds);
  if (!shouldFull && examIdsToSync.length === 0 && runtimeIds.length === 0) {
    return;
  }

  pendingFullSync = false;
  dirtyRuntimeSessionIds.clear();
  autoPushInFlight = true;

  try {
    if (shouldFull) {
      await pushLocalDataToSupabase();
      dirtyExamIds.clear();
    } else {
      for (const exId of examIdsToSync) {
        const res = await syncExamPackageToSupabaseNow(exId);
        if (!res.ok) {
          throw new Error(res.message || 'Gagal sinkronisasi paket soal ke Supabase.');
        }
      }
      if (runtimeIds.length > 0) {
        await pushRuntimeSessionsToSupabase(runtimeIds);
      }
    }
    resetSupabaseAutoSyncBackoff();
  } catch (err: any) {
    // Kembalikan antrean yang gagal agar dikirim ulang setelah masa jeda
    if (shouldFull) {
      pendingFullSync = true;
    } else {
      for (const exId of examIdsToSync) {
        dirtyExamIds.add(exId);
      }
      for (const id of runtimeIds) {
        dirtyRuntimeSessionIds.add(id);
      }
    }
    consecutiveAutoSyncFailures += 1;
    const backoffMs = Math.min(30_000 * consecutiveAutoSyncFailures, 300_000);
    autoSyncPausedUntil = Date.now() + backoffMs;
    const message = formatSupabaseError(err);
    db.prepare(
      `UPDATE supabase_config SET last_tested_at = ?, last_status = 'error', last_message = ? WHERE id = 1`
    ).run(new Date().toISOString(), message);
    console.log(
      `[Supabase Auto-Sync] Sinkronisasi cloud tertunda (${Math.round(backoffMs / 1000)}s jeda):`,
      message
    );
    scheduleAutoPushTimer(backoffMs + 500);
  } finally {
    autoPushInFlight = false;
    if (
      autoPushQueued ||
      pendingFullSync ||
      dirtyExamIds.size > 0 ||
      dirtyRuntimeSessionIds.size > 0
    ) {
      autoPushQueued = false;
      if (Date.now() >= autoSyncPausedUntil) {
        scheduleAutoPushTimer(pendingFullSync || dirtyExamIds.size > 0 ? 600 : 5000);
      }
    }
  }
}

function scheduleAutoPushTimer(delayMs: number) {
  const targetAt = Date.now() + delayMs;
  if (autoPushTimer) {
    // Jangan tunda jadwal yang sudah lebih cepat; hanya percepat jika urgent
    if (targetAt >= autoPushScheduledAt) {
      return;
    }
    clearTimeout(autoPushTimer);
  }
  autoPushScheduledAt = targetAt;
  autoPushTimer = setTimeout(() => {
    autoPushTimer = null;
    autoPushScheduledAt = 0;
    void flushAutoPushQueue();
  }, delayMs);
}

export function triggerAutoPushToSupabase(options?: AutoPushOptions): void {
  const cfg = getEffectiveSupabaseConfig();
  if (!cfg.is_enabled || !isValidSupabaseUrl(cfg.supabase_url) || !cfg.supabase_service_key) {
    return;
  }

  if (options?.scope === 'runtime') {
    if (options.sessionId && Number.isInteger(options.sessionId) && options.sessionId > 0) {
      dirtyRuntimeSessionIds.add(options.sessionId);
    } else {
      pendingFullSync = true;
    }
    if (Date.now() < autoSyncPausedUntil) {
      scheduleAutoPushTimer(autoSyncPausedUntil - Date.now() + 250);
      return;
    }
    // Kumpulkan sync dari 110+ siswa dalam jendela batch 5 detik (1.5 detik jika submit selesai)
    scheduleAutoPushTimer(options.urgent ? 1500 : 5000);
    return;
  }

  pendingFullSync = true;
  if (Date.now() < autoSyncPausedUntil) {
    scheduleAutoPushTimer(autoSyncPausedUntil - Date.now() + 250);
    return;
  }
  if (autoPushTimer) {
    clearTimeout(autoPushTimer);
    autoPushTimer = null;
    autoPushScheduledAt = 0;
  }
  scheduleAutoPushTimer(600);
}
