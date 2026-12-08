import { db, safeParseJsonArray } from './db.ts';

function isValidExamSessionRow(s: any): boolean {
  if (!s || typeof s !== 'object') return false;
  const examId = Number(s.exam_id);
  const participantId = Number(s.participant_id);
  if (!Number.isInteger(examId) || examId <= 0) return false;
  if (!Number.isInteger(participantId) || participantId <= 0) return false;
  if (!['in_progress', 'completed', 'flagged_cheating'].includes(String(s.status || ''))) {
    return false;
  }
  if (typeof s.start_time !== 'string' || Number.isNaN(Date.parse(s.start_time))) return false;
  if (typeof s.end_time !== 'string' || Number.isNaN(Date.parse(s.end_time))) return false;
  return true;
}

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
const inFlightRuntimeSessionIds = new Set<number>();
const knownRemoteSessionPairs = new Set<string>();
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

async function fetchMaxRemoteId(
  supabaseUrl: string,
  serviceKey: string,
  tableName: string
): Promise<number> {
  const res = await fetchWithTimeout(
    `${supabaseUrl}/rest/v1/${tableName}?select=id&order=id.desc&limit=1`,
    {
      method: 'GET',
      headers: {
        apikey: serviceKey,
        Authorization: `Bearer ${serviceKey}`,
      },
    },
    10000
  );
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(
      `Tabel ${tableName}: gagal membaca ID maksimum (${errText || `HTTP ${res.status}`})`
    );
  }
  const rows = (await res.json()) as Array<{ id?: number }>;
  return Number(rows[0]?.id || 0);
}

async function fetchRemoteRowsKeyset(
  supabaseUrl: string,
  serviceKey: string,
  tableName: string,
  selectCols: string,
  extraFilter?: string
): Promise<any[]> {
  const allRows: any[] = [];
  const pageSize = 1000;
  let lastId: number | null = null;
  const baseFilter = extraFilter ? `&${extraFilter}` : '';

  while (true) {
    const idFilter = lastId !== null ? `&id=gt.${lastId}` : '';
    const url = `${supabaseUrl}/rest/v1/${tableName}?select=${encodeURIComponent(selectCols)}${baseFilter}${idFilter}&order=id.asc&limit=${pageSize}`;
    const res = await fetchWithTimeout(
      url,
      {
        method: 'GET',
        headers: {
          apikey: serviceKey,
          Authorization: `Bearer ${serviceKey}`,
        },
      },
      20000
    );
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(
        `Tabel ${tableName}: gagal membaca kunci sinkronisasi (${errText || `HTTP ${res.status}`})`
      );
    }
    const page = (await res.json()) as any[];
    if (page.length === 0) break;
    for (const row of page) {
      allRows.push(row);
      const rid = Number(row.id);
      if (Number.isFinite(rid)) {
        lastId = lastId === null ? rid : Math.max(lastId, rid);
      }
    }
    if (page.length < pageSize) break;
  }

  return allRows;
}

async function upsertSupabaseByNaturalKey(
  supabaseUrl: string,
  serviceKey: string,
  tableName: string,
  onConflict: string,
  selectCols: string,
  rows: any[],
  getNaturalKey: (row: any) => string,
  extraFilter?: string
): Promise<{ table: string; count: number; idMap: Map<number, number> }> {
  const idMap = new Map<number, number>();
  if (rows.length === 0) return { table: tableName, count: 0, idMap };

  const [remoteRows, initialMaxId] = await Promise.all([
    fetchRemoteRowsKeyset(supabaseUrl, serviceKey, tableName, selectCols, extraFilter),
    fetchMaxRemoteId(supabaseUrl, serviceKey, tableName),
  ]);

  const remoteIdByKey = new Map<string, number>();
  const remoteKeyById = new Map<number, string>();
  let nextSafeId = initialMaxId;

  for (const remote of remoteRows) {
    const rid = Number(remote.id);
    const key = getNaturalKey(remote);
    if (Number.isInteger(rid) && rid > 0) {
      remoteIdByKey.set(key, rid);
      remoteKeyById.set(rid, key);
      if (rid > nextSafeId) nextSafeId = rid;
    }
  }

  if (extraFilter) {
    const candidateNewIds: number[] = [];
    for (const row of rows) {
      const key = getNaturalKey(row);
      const localId = Number(row.id);
      if (
        !remoteIdByKey.has(key) &&
        Number.isInteger(localId) &&
        localId > 0 &&
        localId <= nextSafeId &&
        !remoteKeyById.has(localId)
      ) {
        candidateNewIds.push(localId);
      }
    }
    for (let i = 0; i < candidateNewIds.length; i += 100) {
      const batch = candidateNewIds.slice(i, i + 100);
      const existingOutside = await fetchRemoteRowsKeyset(
        supabaseUrl,
        serviceKey,
        tableName,
        selectCols,
        `id=in.(${batch.join(',')})`
      );
      for (const r of existingOutside) {
        const rid = Number(r.id);
        if (Number.isInteger(rid) && rid > 0) {
          remoteKeyById.set(rid, getNaturalKey(r));
          if (rid > nextSafeId) nextSafeId = rid;
        }
      }
    }
  }

  const assignedNewIds = new Set<number>();
  const preparedRows = rows.map((row) => {
    const localId = Number(row.id);
    const key = getNaturalKey(row);
    const existingRemoteId = remoteIdByKey.get(key);

    if (existingRemoteId !== undefined) {
      if (Number.isInteger(localId) && localId > 0) {
        idMap.set(localId, existingRemoteId);
      }
      return { ...row, id: existingRemoteId };
    }

    let resolvedId = localId;
    const idCollides =
      !Number.isInteger(resolvedId) ||
      resolvedId <= 0 ||
      remoteKeyById.has(resolvedId) ||
      assignedNewIds.has(resolvedId);
    if (idCollides) {
      nextSafeId += 1;
      resolvedId = nextSafeId;
    }
    assignedNewIds.add(resolvedId);
    if (Number.isInteger(localId) && localId > 0) {
      idMap.set(localId, resolvedId);
    }
    return { ...row, id: resolvedId };
  });

  const res = await upsertSupabaseTable(supabaseUrl, serviceKey, tableName, onConflict, preparedRows);
  return { ...res, idMap };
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

  const sessionRows = queryRowsBySessionIds('exam_sessions', cleanIds)
    .filter(isValidExamSessionRow)
    .map((s: any) => ({
      ...s,
      question_order: safeParseJsonArray<number>(s.question_order, []),
      violation_logs: safeParseJsonArray(s.violation_logs, []),
    }));
  const answerRows = queryRowsBySessionIds('student_answers', cleanIds).map((a: any) => ({
    ...a,
    is_doubtful: Boolean(a.is_doubtful),
  }));
  const resultRows = queryRowsBySessionIds('exam_results', cleanIds);

  try {
    const examIds = Array.from(
      new Set([
        ...sessionRows.map((s: any) => Number(s.exam_id)),
        ...resultRows.map((r: any) => Number(r.exam_id)),
      ].filter((id) => Number.isInteger(id) && id > 0))
    );
    const examFilter = examIds.length > 0 ? `exam_id=in.(${examIds.join(',')})` : undefined;

    const sessionRes = await upsertSupabaseByNaturalKey(
      cfg.supabase_url,
      cfg.supabase_service_key,
      'exam_sessions',
      'exam_id,participant_id',
      'id,exam_id,participant_id',
      sessionRows,
      (r) => `${r.exam_id}:${r.participant_id}`,
      examFilter
    );
    for (const s of sessionRows) {
      knownRemoteSessionPairs.add(`${s.exam_id}:${s.participant_id}`);
    }

    const remappedAnswerRows = answerRows.map((a: any) => ({
      ...a,
      session_id: sessionRes.idMap.get(Number(a.session_id)) ?? Number(a.session_id),
    }));
    const remappedResultRows = resultRows.map((r: any) => ({
      ...r,
      session_id:
        r.session_id !== null && r.session_id !== undefined
          ? sessionRes.idMap.get(Number(r.session_id)) ?? Number(r.session_id)
          : null,
    }));

    let answersCount = 0;
    let resultsCount = 0;
    let answerError: unknown = null;
    let resultError: unknown = null;

    if (remappedAnswerRows.length > 0) {
      try {
        const answersByRemoteSession = new Map<number, any[]>();
        for (const a of remappedAnswerRows) {
          const sid = Number(a.session_id);
          const list = answersByRemoteSession.get(sid) || [];
          list.push(a);
          answersByRemoteSession.set(sid, list);
        }
        const uniqueRemoteSessionIds = Array.from(answersByRemoteSession.keys());
        for (let i = 0; i < uniqueRemoteSessionIds.length; i += 60) {
          const batchSids = uniqueRemoteSessionIds.slice(i, i + 60);
          const batchAnswers: any[] = [];
          for (const sid of batchSids) {
            batchAnswers.push(...(answersByRemoteSession.get(sid) || []));
          }
          const ansRes = await upsertSupabaseByNaturalKey(
            cfg.supabase_url,
            cfg.supabase_service_key,
            'student_answers',
            'session_id,question_id',
            'id,session_id,question_id',
            batchAnswers,
            (r) => `${r.session_id}:${r.question_id}`,
            `session_id=in.(${batchSids.join(',')})`
          );
          answersCount += ansRes.count;
        }
      } catch (err) {
        answerError = err;
        console.warn('[Supabase Runtime Sync] Gagal sinkronisasi student_answers:', formatSupabaseError(err));
      }
    }

    if (remappedResultRows.length > 0) {
      try {
        const resRes = await upsertSupabaseByNaturalKey(
          cfg.supabase_url,
          cfg.supabase_service_key,
          'exam_results',
          'exam_id,participant_id',
          'id,exam_id,participant_id',
          remappedResultRows,
          (r) => `${r.exam_id}:${r.participant_id}`,
          examFilter
        );
        resultsCount = resRes.count;
      } catch (err) {
        resultError = err;
        console.warn('[Supabase Runtime Sync] Gagal sinkronisasi exam_results:', formatSupabaseError(err));
      }
    }

    const firstSubError = answerError || resultError;
    if (firstSubError) {
      throw firstSubError;
    }

    const totalRows = sessionRes.count + answersCount + resultsCount;
    const now = new Date().toISOString();
    lastAutoSyncAt = now;
    db.prepare(
      `UPDATE supabase_config SET last_tested_at = ?, last_status = 'connected', last_message = ? WHERE id = 1`
    ).run(now, `Auto-Sync sesi aktif berhasil (${totalRows} baris diperbarui ke Supabase).`);

    return { ok: true, total_rows: totalRows };
  } catch (err: any) {
    const msg = String(err?.message || '');
    // Jika tabel master (exams/participants/questions) belum ada di Supabase, fallback full-push 1 kali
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
    .filter(isValidExamSessionRow)
    .map((s: any) => ({
      ...s,
      question_order: safeParseJsonArray<number>(s.question_order, []),
      violation_logs: safeParseJsonArray(s.violation_logs, []),
    }));
  const answerRows = db
    .prepare('SELECT * FROM student_answers')
    .all()
    .map((a: any) => ({
      ...a,
      is_doubtful: Boolean(a.is_doubtful),
    })) as Array<{ id: number }>;
  const resultRows = db.prepare('SELECT * FROM exam_results').all() as Array<{ id: number }>;

  const instSummary = await upsertSupabaseTable(
    cfg.supabase_url,
    cfg.supabase_service_key,
    'institution_settings',
    'id',
    institutionRows
  );
  const examSummary = await upsertSupabaseTable(
    cfg.supabase_url,
    cfg.supabase_service_key,
    'exams',
    'id',
    examRows
  );
  const participantSummary = await upsertSupabaseByNaturalKey(
    cfg.supabase_url,
    cfg.supabase_service_key,
    'participants',
    'exam_number',
    'id,exam_number',
    participantRows,
    (r) => String(r.exam_number || '')
  );
  const questionSummary = await upsertSupabaseTable(
    cfg.supabase_url,
    cfg.supabase_service_key,
    'questions',
    'id',
    questionRows
  );

  const remappedSessionRows = sessionRows.map((s: any) => ({
    ...s,
    participant_id: participantSummary.idMap.get(Number(s.participant_id)) ?? Number(s.participant_id),
  }));
  const sessionSummary = await upsertSupabaseByNaturalKey(
    cfg.supabase_url,
    cfg.supabase_service_key,
    'exam_sessions',
    'exam_id,participant_id',
    'id,exam_id,participant_id',
    remappedSessionRows,
    (r) => `${r.exam_id}:${r.participant_id}`
  );
  for (const s of remappedSessionRows) {
    knownRemoteSessionPairs.add(`${s.exam_id}:${s.participant_id}`);
  }

  const remappedAnswerRows = answerRows.map((a: any) => ({
    ...a,
    session_id: sessionSummary.idMap.get(Number(a.session_id)) ?? Number(a.session_id),
  }));
  const remappedResultRows = resultRows.map((r: any) => ({
    ...r,
    participant_id: participantSummary.idMap.get(Number(r.participant_id)) ?? Number(r.participant_id),
    session_id:
      r.session_id !== null && r.session_id !== undefined
        ? sessionSummary.idMap.get(Number(r.session_id)) ?? Number(r.session_id)
        : null,
  }));

  const answerSummary = await upsertSupabaseByNaturalKey(
    cfg.supabase_url,
    cfg.supabase_service_key,
    'student_answers',
    'session_id,question_id',
    'id,session_id,question_id',
    remappedAnswerRows,
    (r) => `${r.session_id}:${r.question_id}`
  );
  const resultSummary = await upsertSupabaseByNaturalKey(
    cfg.supabase_url,
    cfg.supabase_service_key,
    'exam_results',
    'exam_id,participant_id',
    'id,exam_id,participant_id',
    remappedResultRows,
    (r) => `${r.exam_id}:${r.participant_id}`
  );

  const summary = [
    instSummary,
    examSummary,
    { table: participantSummary.table, count: participantSummary.count },
    questionSummary,
    { table: sessionSummary.table, count: sessionSummary.count },
    { table: answerSummary.table, count: answerSummary.count },
    { table: resultSummary.table, count: resultSummary.count },
  ];

  let prunedRows = 0;
  if (options?.pruneRemoteDeleted) {
    if (!startupHydrated && cfg.is_enabled && (sessionRows.length === 0 || resultRows.length === 0)) {
      const [remoteSessCount, remoteResCount] = await Promise.all([
        fetchRemoteTableExactCount(cfg.supabase_url, cfg.supabase_service_key, 'exam_sessions'),
        fetchRemoteTableExactCount(cfg.supabase_url, cfg.supabase_service_key, 'exam_results'),
      ]);
      if (
        (sessionRows.length === 0 && remoteSessCount > 0) ||
        (resultRows.length === 0 && remoteResCount > 0)
      ) {
        throw new Error(
          'Database lokal belum tersinkron penuh dengan data ujian di Supabase. Jalankan "Tarik dari Supabase" terlebih dahulu sebelum melakukan Push agar hasil ujian siswa di cloud tidak terhapus.'
        );
      }
    }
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
    const pageSize = 1000;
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
      knownRemoteSessionPairs.clear();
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
      if (typeof s.start_time !== 'string' || typeof s.end_time !== 'string') {
        continue;
      }
      const safeStatus = ['in_progress', 'completed', 'flagged_cheating'].includes(String(s.status || ''))
        ? s.status
        : 'in_progress';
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
        JSON.stringify(safeParseJsonArray<number>(s.question_order, [])),
        s.start_time,
        s.end_time,
        safeStatus,
        s.violations_count ?? 0,
        JSON.stringify(safeParseJsonArray(s.violation_logs, [])),
        s.last_synced_at || new Date().toISOString()
      );
      knownRemoteSessionPairs.add(`${s.exam_id}:${s.participant_id}`);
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
  runtimeAnswersSyncedAt = now;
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

let startupHydrationPromise: Promise<void> | null = null;

export function hydrateFromSupabaseOnStartup(): Promise<void> {
  if (startupHydrationPromise) return startupHydrationPromise;
  startupHydrationPromise = (async () => {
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
  })();
  return startupHydrationPromise;
}

export async function waitForStartupHydrationIfRunning(maxWaitMs = 15000): Promise<void> {
  if (startupHydrated || !startupHydrationPromise) return;
  await Promise.race([
    startupHydrationPromise,
    new Promise<void>((resolve) => setTimeout(resolve, maxWaitMs)),
  ]);
}

const recentlyResetSessionKeys = new Map<string, number>();
let runtimePullLastAt = 0;
let runtimeAnswersSyncedAt: string | null = null;
let runtimePullInFlight: Promise<{ changed: boolean; changedExamIds: number[] }> | null = null;

export function markSessionRecentlyReset(examId: number, participantId: number): void {
  const key = `${examId}:${participantId}`;
  recentlyResetSessionKeys.set(key, Date.now() + 20_000);
  knownRemoteSessionPairs.delete(key);
}

export async function fetchRemoteSessionForLogin(
  examId: number,
  participantId: number
): Promise<{
  state: 'exists' | 'missing' | 'unknown';
  session?: any;
  answers?: any[];
}> {
  const cfg = getEffectiveSupabaseConfig();
  if (!cfg.is_enabled || !isValidSupabaseUrl(cfg.supabase_url) || !cfg.supabase_service_key) {
    return { state: 'unknown' };
  }
  try {
    const headers = {
      apikey: cfg.supabase_service_key,
      Authorization: `Bearer ${cfg.supabase_service_key}`,
    };
    const res = await fetchWithTimeout(
      `${cfg.supabase_url}/rest/v1/exam_sessions?exam_id=eq.${examId}&participant_id=eq.${participantId}&select=*&limit=1`,
      { headers },
      5000
    );
    if (!res.ok) return { state: 'unknown' };
    const rows = (await res.json()) as any[];
    if (rows.length === 0) return { state: 'missing' };

    const remoteSession = rows[0];
    let answers: any[] | undefined;
    if (remoteSession.status === 'in_progress') {
      const ansRes = await fetchWithTimeout(
        `${cfg.supabase_url}/rest/v1/student_answers?session_id=eq.${Number(remoteSession.id)}&select=*&limit=1000`,
        { headers },
        5000
      );
      if (ansRes.ok) {
        answers = (await ansRes.json()) as any[];
      }
    }
    return { state: 'exists', session: remoteSession, answers };
  } catch {
    return { state: 'unknown' };
  }
}

export async function checkRemoteSessionExists(
  examId: number,
  participantId: number
): Promise<'exists' | 'missing' | 'unknown'> {
  const res = await fetchRemoteSessionForLogin(examId, participantId);
  return res.state;
}

function parseIsoMs(value: unknown): number {
  if (typeof value !== 'string' || !value) return 0;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : 0;
}

export async function pullRuntimeUpdatesFromSupabase(options?: {
  minIntervalMs?: number;
}): Promise<{ changed: boolean; changedExamIds: number[] }> {
  const cfg = getEffectiveSupabaseConfig();
  if (!cfg.is_enabled || !isValidSupabaseUrl(cfg.supabase_url) || !cfg.supabase_service_key) {
    return { changed: false, changedExamIds: [] };
  }

  const minIntervalMs = options?.minIntervalMs ?? 2500;
  if (runtimePullInFlight) {
    return runtimePullInFlight;
  }
  if (Date.now() - runtimePullLastAt < minIntervalMs) {
    return { changed: false, changedExamIds: [] };
  }

  runtimePullInFlight = (async () => {
    try {
      const headers = {
        apikey: cfg.supabase_service_key,
        Authorization: `Bearer ${cfg.supabase_service_key}`,
      };

      const fetchAllPaged = async (table: string, extraFilter = '') => {
        const out: any[] = [];
        const pageSize = 1000;
        let lastId: number | null = null;
        while (true) {
          const idFilter = lastId !== null ? `&id=gt.${lastId}` : '';
          const url = `${cfg.supabase_url}/rest/v1/${table}?select=*${extraFilter}${idFilter}&order=id.asc&limit=${pageSize}`;
          const res = await fetchWithTimeout(url, { headers }, 20000);
          if (!res.ok) {
            throw new Error(`HTTP ${res.status} on ${table}`);
          }
          const rows = (await res.json()) as any[];
          if (rows.length === 0) break;
          for (const row of rows) {
            out.push(row);
            const rid = Number(row.id);
            if (Number.isFinite(rid)) {
              lastId = lastId === null ? rid : Math.max(lastId, rid);
            }
          }
          if (rows.length < pageSize) break;
        }
        return out;
      };

      const pullStartedIso = new Date().toISOString();
      const answersDeltaFilter =
        runtimeAnswersSyncedAt !== null
          ? `&updated_at=gte.${encodeURIComponent(
              new Date(Math.max(0, Date.parse(runtimeAnswersSyncedAt) - 120_000)).toISOString()
            )}`
          : '';

      const [remoteSessions, remoteAnswers, remoteResults] = await Promise.all([
        fetchAllPaged('exam_sessions'),
        fetchAllPaged('student_answers', answersDeltaFilter),
        fetchAllPaged('exam_results'),
      ]);

      const nowMs = Date.now();
      for (const [k, exp] of recentlyResetSessionKeys.entries()) {
        if (exp <= nowMs) recentlyResetSessionKeys.delete(k);
      }

      const localExamIds = new Set(
        (db.prepare('SELECT id FROM exams').all() as Array<{ id: number }>).map((r) => r.id)
      );
      const localParticipantIds = new Set(
        (db.prepare('SELECT id FROM participants').all() as Array<{ id: number }>).map((r) => r.id)
      );

      if (runtimeAnswersSyncedAt !== null) {
        const existingLocalPairs = new Set(
          (
            db.prepare('SELECT exam_id, participant_id FROM exam_sessions').all() as Array<{
              exam_id: number;
              participant_id: number;
            }>
          ).map((r) => `${r.exam_id}:${r.participant_id}`)
        );
        const newRemoteSids = remoteSessions
          .filter(
            (rs) =>
              localExamIds.has(Number(rs.exam_id)) &&
              localParticipantIds.has(Number(rs.participant_id)) &&
              !existingLocalPairs.has(`${Number(rs.exam_id)}:${Number(rs.participant_id)}`)
          )
          .map((rs) => Number(rs.id))
          .filter((id) => Number.isInteger(id) && id > 0);
        if (newRemoteSids.length > 0) {
          const seenAnsIds = new Set(remoteAnswers.map((a) => Number(a.id)));
          for (let i = 0; i < newRemoteSids.length; i += 60) {
            const chunk = newRemoteSids.slice(i, i + 60);
            const extraAns = await fetchAllPaged(
              'student_answers',
              `&session_id=in.(${chunk.join(',')})`
            );
            for (const a of extraAns) {
              if (!seenAnsIds.has(Number(a.id))) {
                seenAnsIds.add(Number(a.id));
                remoteAnswers.push(a);
              }
            }
          }
        }
      }

      const needExams = remoteSessions.some((s) => !localExamIds.has(Number(s.exam_id)));
      const needParticipants = remoteSessions.some(
        (s) => !localParticipantIds.has(Number(s.participant_id))
      );

      let missingExams: any[] = [];
      let missingParticipants: any[] = [];
      if (needExams) {
        missingExams = await fetchAllPaged('exams');
      }
      if (needParticipants) {
        missingParticipants = await fetchAllPaged('participants');
      }

      const changedExamIds = new Set<number>();

      const mergeTx = db.transaction(() => {
        for (const ex of missingExams) {
          if (localExamIds.has(Number(ex.id))) continue;
          db.prepare(`
            INSERT INTO exams (id, title, subject_name, exam_token, duration_minutes, kkm, status, is_active, randomize_questions, show_result_to_student, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO NOTHING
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
          localExamIds.add(Number(ex.id));
        }

        for (const p of missingParticipants) {
          if (localParticipantIds.has(Number(p.id))) continue;
          db.prepare(`
            INSERT INTO participants (id, exam_number, full_name, gender, room, class_name, is_active, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(exam_number) DO NOTHING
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
          localParticipantIds.add(Number(p.id));
        }

        const localSessions = db
          .prepare('SELECT id, exam_id, participant_id, status, violations_count, last_synced_at FROM exam_sessions')
          .all() as Array<{
            id: number;
            exam_id: number;
            participant_id: number;
            status: string;
            violations_count: number;
            last_synced_at: string;
          }>;

        const localByPair = new Map<string, (typeof localSessions)[number]>();
        const existingLocalSessionIds = new Set<number>();
        for (const ls of localSessions) {
          localByPair.set(`${ls.exam_id}:${ls.participant_id}`, ls);
          existingLocalSessionIds.add(Number(ls.id));
        }

        const remoteSessionIdToLocalId = new Map<number, number>();
        const remoteSessionPairs = new Set<string>();
        const unpushedLocalSessionIds: number[] = [];

        for (const rs of remoteSessions) {
          const examId = Number(rs.exam_id);
          const participantId = Number(rs.participant_id);
          const pairKey = `${examId}:${participantId}`;
          remoteSessionPairs.add(pairKey);
          knownRemoteSessionPairs.add(pairKey);
          if (!localExamIds.has(examId) || !localParticipantIds.has(participantId)) {
            continue;
          }
          if (recentlyResetSessionKeys.has(pairKey)) {
            continue;
          }

          const existing = localByPair.get(pairKey);
          const remoteSyncedMs = parseIsoMs(rs.last_synced_at);
          const qOrderStr = JSON.stringify(safeParseJsonArray<number>(rs.question_order, []));
          const vLogsStr = JSON.stringify(safeParseJsonArray(rs.violation_logs, []));
          const remoteStatus = ['in_progress', 'completed', 'flagged_cheating'].includes(
            String(rs.status || '')
          )
            ? rs.status
            : 'in_progress';
          const remoteViolations = Number(rs.violations_count ?? 0);

          if (!existing) {
            const remoteSid = Number(rs.id);
            let newLocalId: number;
            if (
              Number.isInteger(remoteSid) &&
              remoteSid > 0 &&
              !existingLocalSessionIds.has(remoteSid)
            ) {
              db.prepare(`
                INSERT INTO exam_sessions (
                  id, exam_id, participant_id, question_order, start_time, end_time,
                  status, violations_count, violation_logs, last_synced_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
              `).run(
                remoteSid,
                examId,
                participantId,
                qOrderStr,
                rs.start_time,
                rs.end_time,
                remoteStatus,
                remoteViolations,
                vLogsStr,
                rs.last_synced_at || new Date().toISOString()
              );
              newLocalId = remoteSid;
              existingLocalSessionIds.add(remoteSid);
            } else {
              const insertRes = db
                .prepare(`
                  INSERT INTO exam_sessions (
                    exam_id, participant_id, question_order, start_time, end_time,
                    status, violations_count, violation_logs, last_synced_at
                  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                `)
                .run(
                  examId,
                  participantId,
                  qOrderStr,
                  rs.start_time,
                  rs.end_time,
                  remoteStatus,
                  remoteViolations,
                  vLogsStr,
                  rs.last_synced_at || new Date().toISOString()
                );
              newLocalId = Number(insertRes.lastInsertRowid);
              existingLocalSessionIds.add(newLocalId);
            }
            remoteSessionIdToLocalId.set(remoteSid, newLocalId);
            changedExamIds.add(examId);
          } else {
            remoteSessionIdToLocalId.set(Number(rs.id), existing.id);
            if (dirtyRuntimeSessionIds.has(existing.id) || inFlightRuntimeSessionIds.has(existing.id)) {
              continue;
            }
            const localSyncedMs = parseIsoMs(existing.last_synced_at);
            const statusEscalated =
              existing.status === 'in_progress' &&
              (remoteStatus === 'completed' || remoteStatus === 'flagged_cheating');
            if (
              remoteSyncedMs > localSyncedMs ||
              statusEscalated ||
              remoteViolations > Number(existing.violations_count)
            ) {
              const nextViolations =
                remoteSyncedMs > localSyncedMs && remoteStatus === 'in_progress'
                  ? remoteViolations
                  : Math.max(remoteViolations, Number(existing.violations_count));
              db.prepare(`
                UPDATE exam_sessions
                SET question_order = ?, start_time = ?, end_time = ?,
                    status = ?, violations_count = ?, violation_logs = ?, last_synced_at = ?
                WHERE id = ?
              `).run(
                qOrderStr,
                rs.start_time,
                rs.end_time,
                remoteStatus,
                nextViolations,
                vLogsStr,
                rs.last_synced_at || existing.last_synced_at,
                existing.id
              );
              if (remoteStatus === 'in_progress') {
                db.prepare('DELETE FROM exam_results WHERE session_id = ?').run(existing.id);
              }
              changedExamIds.add(examId);
            }
          }
        }

        // Remove stale local sessions ONLY when previously confirmed in Supabase (so unpushed local sessions are never dropped)
        for (const ls of localSessions) {
          const pairKey = `${ls.exam_id}:${ls.participant_id}`;
          if (remoteSessionPairs.has(pairKey)) continue;
          if (
            autoPushInFlight ||
            pendingFullSync ||
            dirtyRuntimeSessionIds.has(ls.id) ||
            inFlightRuntimeSessionIds.has(ls.id)
          ) {
            continue;
          }
          const localSyncedMs = parseIsoMs(ls.last_synced_at);
          if (localSyncedMs > 0 && nowMs - localSyncedMs < 15_000) {
            continue;
          }
          if (!knownRemoteSessionPairs.has(pairKey)) {
            if (!recentlyResetSessionKeys.has(pairKey)) {
              unpushedLocalSessionIds.push(ls.id);
            }
            continue;
          }
          db.prepare('DELETE FROM exam_results WHERE session_id = ?').run(ls.id);
          db.prepare('DELETE FROM student_answers WHERE session_id = ?').run(ls.id);
          db.prepare('DELETE FROM exam_sessions WHERE id = ?').run(ls.id);
          knownRemoteSessionPairs.delete(pairKey);
          changedExamIds.add(ls.exam_id);
        }

        const localQuestionIds = new Set(
          (db.prepare('SELECT id FROM questions').all() as Array<{ id: number }>).map((r) => r.id)
        );
        const localAnswersMap = new Map<string, { selected_option: string | null; is_doubtful: number; updated_ms: number }>();
        const existingAnsRows = db
          .prepare('SELECT session_id, question_id, selected_option, is_doubtful, updated_at FROM student_answers')
          .all() as Array<{
            session_id: number;
            question_id: number;
            selected_option: string | null;
            is_doubtful: number;
            updated_at: string;
          }>;
        for (const row of existingAnsRows) {
          localAnswersMap.set(`${row.session_id}:${row.question_id}`, {
            selected_option: row.selected_option,
            is_doubtful: Number(row.is_doubtful),
            updated_ms: parseIsoMs(row.updated_at),
          });
        }

        const sessionExamMap = new Map<number, number>(
          (
            db.prepare('SELECT id, exam_id FROM exam_sessions').all() as Array<{
              id: number;
              exam_id: number;
            }>
          ).map((r) => [r.id, r.exam_id])
        );

        const upsertAnswerStmt = db.prepare(`
          INSERT INTO student_answers (session_id, question_id, selected_option, is_doubtful, updated_at)
          VALUES (?, ?, ?, ?, ?)
          ON CONFLICT(session_id, question_id) DO UPDATE SET
            selected_option = excluded.selected_option,
            is_doubtful = excluded.is_doubtful,
            updated_at = excluded.updated_at
        `);

        for (const ra of remoteAnswers) {
          const localSessionId = remoteSessionIdToLocalId.get(Number(ra.session_id));
          const qId = Number(ra.question_id);
          if (!localSessionId || !localQuestionIds.has(qId)) continue;
          if (dirtyRuntimeSessionIds.has(localSessionId)) continue;

          const ansKey = `${localSessionId}:${qId}`;
          const existingAns = localAnswersMap.get(ansKey);
          const remoteUpdatedMs = parseIsoMs(ra.updated_at);
          const remoteOpt = ra.selected_option || null;
          const remoteDoubt = ra.is_doubtful ? 1 : 0;

          if (
            !existingAns ||
            remoteUpdatedMs > existingAns.updated_ms ||
            (remoteUpdatedMs === existingAns.updated_ms &&
              (existingAns.selected_option !== remoteOpt || existingAns.is_doubtful !== remoteDoubt))
          ) {
            upsertAnswerStmt.run(
              localSessionId,
              qId,
              remoteOpt,
              remoteDoubt,
              ra.updated_at || new Date().toISOString()
            );
            const exId = sessionExamMap.get(localSessionId);
            if (exId) changedExamIds.add(exId);
          }
        }

        const localResultPairs = new Map<string, { final_score: number; completed_ms: number }>();
        for (const lr of db
          .prepare('SELECT exam_id, participant_id, final_score, completed_at FROM exam_results')
          .all() as Array<{
          exam_id: number;
          participant_id: number;
          final_score: number;
          completed_at: string;
        }>) {
          localResultPairs.set(`${lr.exam_id}:${lr.participant_id}`, {
            final_score: Number(lr.final_score),
            completed_ms: parseIsoMs(lr.completed_at),
          });
        }

        const upsertResultStmt = db.prepare(`
          INSERT INTO exam_results (
            exam_id, participant_id, session_id,
            total_correct, total_wrong, total_empty, final_score, passing_status, completed_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(exam_id, participant_id) DO UPDATE SET
            session_id = excluded.session_id,
            total_correct = excluded.total_correct,
            total_wrong = excluded.total_wrong,
            total_empty = excluded.total_empty,
            final_score = excluded.final_score,
            passing_status = excluded.passing_status,
            completed_at = excluded.completed_at
        `);

        for (const rr of remoteResults) {
          const examId = Number(rr.exam_id);
          const participantId = Number(rr.participant_id);
          const pairKey = `${examId}:${participantId}`;
          if (recentlyResetSessionKeys.has(pairKey)) continue;
          if (!localExamIds.has(examId) || !localParticipantIds.has(participantId)) continue;

          const localSessionId = remoteSessionIdToLocalId.get(Number(rr.session_id));
          if (!localSessionId) continue;

          const existingRes = localResultPairs.get(pairKey);
          const remoteCompMs = parseIsoMs(rr.completed_at);
          if (!existingRes || remoteCompMs > existingRes.completed_ms) {
            upsertResultStmt.run(
              examId,
              participantId,
              localSessionId,
              rr.total_correct ?? 0,
              rr.total_wrong ?? 0,
              rr.total_empty ?? 0,
              rr.final_score ?? 0,
              rr.passing_status || 'BELUM LULUS',
              rr.completed_at || new Date().toISOString()
            );
            changedExamIds.add(examId);
          }
        }

        syncSqliteSequence('exam_sessions');
        syncSqliteSequence('student_answers');
        syncSqliteSequence('exam_results');
        return unpushedLocalSessionIds;
      });

      const unpushedIds = mergeTx();
      for (const sid of unpushedIds) {
        triggerAutoPushToSupabase({ scope: 'runtime', sessionId: sid });
      }
      runtimeAnswersSyncedAt = pullStartedIso;
      runtimePullLastAt = Date.now();
      return {
        changed: changedExamIds.size > 0,
        changedExamIds: Array.from(changedExamIds),
      };
    } catch {
      runtimePullLastAt = Date.now();
      return { changed: false, changedExamIds: [] };
    } finally {
      runtimePullInFlight = null;
    }
  })();

  return runtimePullInFlight;
}

export async function ensureSqliteSequenceSyncedWithSupabase(
  tableName: 'exams' | 'questions' | 'participants'
): Promise<void> {
  const cfg = getEffectiveSupabaseConfig();
  if (!cfg.is_enabled || !isValidSupabaseUrl(cfg.supabase_url) || !cfg.supabase_service_key) {
    return;
  }

  try {
    const res = await fetchWithTimeout(
      `${cfg.supabase_url}/rest/v1/${tableName}?select=id&order=id.desc&limit=1`,
      {
        headers: {
          apikey: cfg.supabase_service_key,
          Authorization: `Bearer ${cfg.supabase_service_key}`,
        },
      },
      3000
    );
    if (!res.ok) return;
    const rows = (await res.json()) as Array<{ id?: number }>;
    const remoteMax = Number(rows[0]?.id || 0);
    if (!Number.isInteger(remoteMax) || remoteMax <= 0) return;

    const localRow = db
      .prepare(`SELECT COALESCE(MAX(id), 0) AS max_id FROM ${tableName}`)
      .get() as { max_id: number };
    const targetSeq = Math.max(remoteMax, Number(localRow?.max_id || 0));

    const seqRow = db
      .prepare('SELECT seq FROM sqlite_sequence WHERE name = ?')
      .get(tableName) as { seq: number } | undefined;

    if (seqRow) {
      if (targetSeq > Number(seqRow.seq)) {
        db.prepare('UPDATE sqlite_sequence SET seq = ? WHERE name = ?').run(targetSeq, tableName);
      }
    } else if (targetSeq > 0) {
      db.prepare('INSERT INTO sqlite_sequence (name, seq) VALUES (?, ?)').run(tableName, targetSeq);
    }
  } catch {
    // Offline fallback: keep local sequence
  }
}

let catalogPullLastAt = 0;
let catalogPullInFlight: Promise<{ changed: boolean }> | null = null;

export async function pullCatalogUpdatesFromSupabase(options?: {
  minIntervalMs?: number;
  targetExamId?: number;
}): Promise<{ changed: boolean }> {
  const cfg = getEffectiveSupabaseConfig();
  if (!cfg.is_enabled || !isValidSupabaseUrl(cfg.supabase_url) || !cfg.supabase_service_key) {
    return { changed: false };
  }

  const minIntervalMs = options?.minIntervalMs ?? 3000;
  if (catalogPullInFlight) {
    return catalogPullInFlight;
  }
  if (Date.now() - catalogPullLastAt < minIntervalMs) {
    return { changed: false };
  }

  catalogPullInFlight = (async () => {
    try {
      const headers = {
        apikey: cfg.supabase_service_key,
        Authorization: `Bearer ${cfg.supabase_service_key}`,
      };

      const examsRes = await fetchWithTimeout(
        `${cfg.supabase_url}/rest/v1/exams?select=*&order=id.asc&limit=1000`,
        { headers },
        5000
      );
      if (!examsRes.ok) {
        catalogPullLastAt = Date.now();
        return { changed: false };
      }

      const remoteExams = (await examsRes.json()) as any[];
      const localExams = db
        .prepare(
          'SELECT id, title, subject_name, exam_token, duration_minutes, kkm, status, is_active, randomize_questions, show_result_to_student, (SELECT COUNT(*) FROM questions q WHERE q.exam_id = exams.id) AS qcount FROM exams'
        )
        .all() as any[];

      const localById = new Map<number, any>(localExams.map((e) => [Number(e.id), e]));
      const examsNeedingQuestions = new Set<number>();
      let changed = false;

      const upsertExamTx = db.transaction(() => {
        for (const ex of remoteExams) {
          const id = Number(ex.id);
          if (!Number.isInteger(id) || id <= 0) continue;
          if (dirtyExamIds.has(id)) continue;

          const existing = localById.get(id);
          const nextActive = ex.is_active ? 1 : 0;
          const nextRand = ex.randomize_questions ? 1 : 0;
          const nextShow = ex.show_result_to_student ? 1 : 0;
          const nextStatus = ex.status || (nextActive ? 'Aktif' : 'Draft');
          const nextToken = ex.exam_token || '';

          if (!existing) {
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
              id,
              ex.title,
              ex.subject_name,
              nextToken,
              ex.duration_minutes,
              ex.kkm,
              nextStatus,
              nextActive,
              nextRand,
              nextShow,
              ex.created_at || new Date().toISOString()
            );
            examsNeedingQuestions.add(id);
            changed = true;
          } else {
            const differs =
              existing.title !== ex.title ||
              existing.subject_name !== ex.subject_name ||
              (existing.exam_token || '') !== nextToken ||
              Number(existing.duration_minutes) !== Number(ex.duration_minutes) ||
              Number(existing.kkm) !== Number(ex.kkm) ||
              existing.status !== nextStatus ||
              Number(existing.is_active) !== nextActive ||
              Number(existing.randomize_questions) !== nextRand ||
              Number(existing.show_result_to_student) !== nextShow;

            if (differs) {
              db.prepare(`
                UPDATE exams
                SET title = ?, subject_name = ?, exam_token = ?, duration_minutes = ?, kkm = ?,
                    status = ?, is_active = ?, randomize_questions = ?, show_result_to_student = ?
                WHERE id = ?
              `).run(
                ex.title,
                ex.subject_name,
                nextToken,
                ex.duration_minutes,
                ex.kkm,
                nextStatus,
                nextActive,
                nextRand,
                nextShow,
                id
              );
              changed = true;
            }
            if (Number(existing.qcount || 0) === 0 || options?.targetExamId === id) {
              examsNeedingQuestions.add(id);
            }
          }
        }
        syncSqliteSequence('exams');
      });
      upsertExamTx();

      const targetIds = Array.from(examsNeedingQuestions).filter((id) => !dirtyExamIds.has(id));
      if (targetIds.length > 0) {
        const fetchedQuestions: any[] = [];
        for (let i = 0; i < targetIds.length; i += 25) {
          const chunkIds = targetIds.slice(i, i + 25);
          let lastQId: number | null = null;
          while (true) {
            const idFilter = lastQId !== null ? `&id=gt.${lastQId}` : '';
            const qUrl = `${cfg.supabase_url}/rest/v1/questions?exam_id=in.(${chunkIds.join(',')})&select=*${idFilter}&order=id.asc&limit=1000`;
            const qRes = await fetchWithTimeout(qUrl, { headers }, 6000);
            if (!qRes.ok) break;
            const page = (await qRes.json()) as any[];
            if (page.length === 0) break;
            fetchedQuestions.push(...page);
            const last = Number(page[page.length - 1]?.id);
            if (Number.isFinite(last)) lastQId = last;
            if (page.length < 1000) break;
          }
        }

        if (fetchedQuestions.length > 0) {
          const qTx = db.transaction(() => {
            const stmt = db.prepare(`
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
            `);
            for (const q of fetchedQuestions) {
              const rawAns = String(q.correct_answer || 'A').toUpperCase();
              const safeAns = ['A', 'B', 'C', 'D', 'E'].includes(rawAns) ? rawAns : 'A';
              stmt.run(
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
            syncSqliteSequence('questions');
          });
          qTx();
          changed = true;
        }
      }

      catalogPullLastAt = Date.now();
      return { changed };
    } catch {
      catalogPullLastAt = Date.now();
      return { changed: false };
    } finally {
      catalogPullInFlight = null;
    }
  })();

  return catalogPullInFlight;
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

    await upsertSupabaseByNaturalKey(
      cfg.supabase_url,
      cfg.supabase_service_key,
      'participants',
      'exam_number',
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
  for (const id of runtimeIds) {
    dirtyRuntimeSessionIds.delete(id);
    inFlightRuntimeSessionIds.add(id);
  }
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
    for (const id of runtimeIds) {
      inFlightRuntimeSessionIds.delete(id);
    }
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
