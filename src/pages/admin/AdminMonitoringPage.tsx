import {
  AlertTriangle,
  CheckCircle2,
  Eye,
  RefreshCw,
  RotateCcw,
  Search,
  ShieldAlert,
  Unlock,
  Users,
  X,
} from 'lucide-react';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useMonitoringSocket } from '../../hooks/useMonitoringSocket';
import { apiFetch } from '../../lib/api';
import type { Exam, MonitoringEntry } from '../../types/cbt';

interface ExamSessionSummary {
  in_progress: number;
  completed: number;
  flagged_cheating: number;
}

interface MonitoringResponse {
  exam: { id: number; title: string; subject_name: string };
  summary: {
    total_registered: number;
    in_progress: number;
    completed: number;
    flagged_cheating: number;
    not_started: number;
  };
  exam_summaries?: Record<number, ExamSessionSummary>;
  empty_completed_count?: number;
  rows: MonitoringEntry[];
}

export const AdminMonitoringPage: React.FC = () => {
  const [exams, setExams] = useState<Exam[]>([]);
  const [selectedExamId, setSelectedExamId] = useState<string>('ACTIVE');
  const [statusFilter, setStatusFilter] = useState<string>('ALL');
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [data, setData] = useState<MonitoringResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [actionMsg, setActionMsg] = useState<string | null>(null);
  const [liveEnabled, setLiveEnabled] = useState(true);
  const [logModalEntry, setLogModalEntry] = useState<MonitoringEntry | null>(null);
  const [actionBusyId, setActionBusyId] = useState<number | null>(null);
  const [bulkReopenConfirming, setBulkReopenConfirming] = useState(false);
  const [bulkReopenBusy, setBulkReopenBusy] = useState(false);

  const debounceRef = useRef<number | null>(null);
  const selectedExamRef = useRef(selectedExamId);

  useEffect(() => {
    selectedExamRef.current = selectedExamId;
  }, [selectedExamId]);

  const fetchMonitoring = useCallback(async (examFilter: string) => {
    if (!examFilter) return;
    try {
      const res = await apiFetch<MonitoringResponse>(
        `/api/admin/monitoring?exam_id=${encodeURIComponent(examFilter)}`,
        { admin: true }
      );
      setData(res);
      setErrorMsg(null);
    } catch (err: any) {
      setErrorMsg(err?.message || 'Gagal memuat data monitoring.');
    } finally {
      setLoading(false);
    }
  }, []);

  const scheduleLiveRefresh = useCallback(() => {
    if (debounceRef.current !== null) {
      window.clearTimeout(debounceRef.current);
    }
    debounceRef.current = window.setTimeout(() => {
      debounceRef.current = null;
      void fetchMonitoring(selectedExamRef.current);
    }, 150);
  }, [fetchMonitoring]);

  useEffect(() => {
    return () => {
      if (debounceRef.current !== null) {
        window.clearTimeout(debounceRef.current);
      }
    };
  }, []);

  useEffect(() => {
    apiFetch<{ exams: Exam[] }>('/api/admin/exams', { admin: true })
      .then((res) => {
        setExams(res.exams);
      })
      .catch(() => {});
    void fetchMonitoring('ACTIVE');
  }, [fetchMonitoring]);

  useMonitoringSocket({
    enabled: liveEnabled,
    onEvent: (event) => {
      const current = selectedExamRef.current;
      if (
        current === 'ACTIVE' ||
        !event.examId ||
        String(event.examId) === current ||
        event.type === 'reset'
      ) {
        scheduleLiveRefresh();
      }
    },
    onReconnect: () => {
      void fetchMonitoring(selectedExamRef.current);
    },
  });

  const handleResetSession = async (sessionId: number) => {
    setActionBusyId(sessionId);
    setActionMsg(null);
    try {
      await apiFetch(`/api/admin/sessions/${sessionId}/reset`, {
        method: 'POST',
        admin: true,
      });
      setActionMsg('Sesi berhasil direset total (siswa dapat mulai dari awal).');
      await fetchMonitoring(selectedExamId);
    } catch (err: any) {
      setErrorMsg(err?.message || 'Gagal mereset sesi.');
    } finally {
      setActionBusyId(null);
    }
  };

  const handleReopenSession = async (sessionId: number) => {
    setActionBusyId(sessionId);
    setActionMsg(null);
    try {
      const res = await apiFetch<{ ok: boolean; preserved_answers: number }>(
        `/api/admin/sessions/${sessionId}/reopen`,
        {
          method: 'POST',
          admin: true,
        }
      );
      setActionMsg(
        `Akses login dibuka kembali tanpa menghapus jawaban (${res.preserved_answers} jawaban tersimpan).`
      );
      await fetchMonitoring(selectedExamId);
    } catch (err: any) {
      setErrorMsg(err?.message || 'Gagal membuka ulang akses login.');
    } finally {
      setActionBusyId(null);
    }
  };

  const handleForceFinish = async (sessionId: number) => {
    setActionBusyId(sessionId);
    setActionMsg(null);
    try {
      await apiFetch(`/api/admin/sessions/${sessionId}/force-finish`, {
        method: 'POST',
        admin: true,
      });
      await fetchMonitoring(selectedExamId);
    } catch (err: any) {
      setErrorMsg(err?.message || 'Gagal menyelesaikan sesi.');
    } finally {
      setActionBusyId(null);
    }
  };

  const handleBulkReopenEmptyCompleted = async () => {
    if (selectedExamId === 'ACTIVE') return;
    setBulkReopenBusy(true);
    setActionMsg(null);
    setErrorMsg(null);
    try {
      const res = await apiFetch<{ ok: boolean; reopened_count: number; message?: string }>(
        `/api/admin/exams/${encodeURIComponent(selectedExamId)}/reopen-empty-completed`,
        {
          method: 'POST',
          admin: true,
        }
      );
      setBulkReopenConfirming(false);
      setActionMsg(
        res.reopened_count > 0
          ? `Login dibuka kembali untuk ${res.reopened_count} peserta yang berstatus selesai tanpa jawaban. Peserta kini dapat login ulang untuk mengerjakan kembali.`
          : res.message || 'Tidak ada sesi selesai tanpa jawaban yang perlu dibuka ulang.'
      );
      await fetchMonitoring(selectedExamId);
    } catch (err: any) {
      setErrorMsg(err?.message || 'Gagal membuka ulang login massal.');
    } finally {
      setBulkReopenBusy(false);
    }
  };

  const sortedExams = useMemo(() => {
    const summaries = data?.exam_summaries || {};
    return [...exams].sort((a, b) => {
      const sa = summaries[a.id];
      const sb = summaries[b.id];
      const scoreA = (sa?.in_progress || 0) * 1000 + (sa?.flagged_cheating || 0) * 100 + (sa?.completed || 0);
      const scoreB = (sb?.in_progress || 0) * 1000 + (sb?.flagged_cheating || 0) * 100 + (sb?.completed || 0);
      if (scoreB !== scoreA) return scoreB - scoreA;
      return a.id - b.id;
    });
  }, [exams, data?.exam_summaries]);

  const filteredRows = useMemo(() => {
    const rows = data?.rows || [];
    const q = searchQuery.trim().toLowerCase();
    return rows.filter((row) => {
      if (statusFilter !== 'ALL' && row.status !== statusFilter) {
        return false;
      }
      if (!q) return true;
      return (
        row.full_name.toLowerCase().includes(q) ||
        row.exam_number.toLowerCase().includes(q) ||
        row.class_name.toLowerCase().includes(q) ||
        row.subject_name.toLowerCase().includes(q)
      );
    });
  }, [data?.rows, searchQuery, statusFilter]);

  const isAllActiveMode = selectedExamId === 'ACTIVE';
  const emptyCompletedCount = useMemo(() => {
    if (typeof data?.empty_completed_count === 'number') {
      return data.empty_completed_count;
    }
    return (data?.rows || []).filter(
      (r) =>
        (r.status === 'completed' || r.status === 'flagged_cheating') &&
        r.final_score === null &&
        r.answered_count === 0
    ).length;
  }, [data]);

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h1 className="text-xl font-bold text-slate-900 dark:text-white">
            Monitoring Live &amp; Reset Sesi Peserta
          </h1>
          <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
            Pantau progres pengerjaan secara real-time, pelanggaran tab, dan reset sesi apabila
            perangkat siswa terkendala.
          </p>
        </div>

        <div className="flex items-center gap-2.5">
          <label className="inline-flex items-center gap-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-2 text-xs font-medium cursor-pointer">
            <input
              type="checkbox"
              checked={liveEnabled}
              onChange={(e) => setLiveEnabled(e.target.checked)}
              className="h-3.5 w-3.5 accent-blue-600"
            />
            Pembaruan Real-Time
          </label>
          <button
            type="button"
            onClick={() => void fetchMonitoring(selectedExamId)}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-3.5 py-2 text-xs font-semibold hover:bg-slate-50 dark:hover:bg-slate-800"
          >
            <RefreshCw className="h-3.5 w-3.5" />
            Muat Ulang
          </button>
        </div>
      </div>

      {errorMsg && (
        <div className="rounded-xl border border-rose-300 dark:border-rose-800 bg-rose-50 dark:bg-rose-950/40 px-4 py-3 text-xs font-medium text-rose-800 dark:text-rose-200">
          {errorMsg}
        </div>
      )}
      {actionMsg && (
        <div className="rounded-xl border border-emerald-300 dark:border-emerald-800 bg-emerald-50 dark:bg-emerald-950/40 px-4 py-3 text-xs font-medium text-emerald-800 dark:text-emerald-200 flex items-center justify-between gap-2">
          <span>{actionMsg}</span>
          <button
            type="button"
            onClick={() => setActionMsg(null)}
            className="rounded p-0.5 hover:bg-emerald-100 dark:hover:bg-emerald-900/50"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {/* Exam & Search Filters */}
      <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4 grid grid-cols-1 lg:grid-cols-12 gap-3 items-end">
        <div className="lg:col-span-5">
          <label className="block text-[11px] font-semibold text-slate-500 dark:text-slate-400 mb-1">
            Pantau Paket Ujian
          </label>
          <select
            value={selectedExamId}
            onChange={(e) => {
              const nextVal = e.target.value;
              setBulkReopenConfirming(false);
              setSelectedExamId(nextVal);
              setLoading(true);
              void fetchMonitoring(nextVal);
            }}
            className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-xs font-medium"
          >
            <option value="ACTIVE">
              Semua Paket yang Sedang Berjalan / Ada Sesi
            </option>
            {sortedExams.map((ex) => {
              const s = data?.exam_summaries?.[ex.id];
              const parts: string[] = [];
              if (s?.in_progress) parts.push(`${s.in_progress} aktif`);
              if (s?.completed) parts.push(`${s.completed} selesai`);
              if (s?.flagged_cheating) parts.push(`${s.flagged_cheating} terkunci`);
              const badge = parts.length > 0 ? ` [${parts.join(', ')}]` : '';
              return (
                <option key={ex.id} value={String(ex.id)}>
                  {ex.subject_name} — {ex.title} ({ex.status}){badge}
                </option>
              );
            })}
          </select>
        </div>

        <div className="lg:col-span-3">
          <label className="block text-[11px] font-semibold text-slate-500 dark:text-slate-400 mb-1">
            Filter Status Sesi
          </label>
          <select
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value)}
            className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-xs font-medium"
          >
            <option value="ALL">Semua Status</option>
            <option value="in_progress">Sedang Mengerjakan</option>
            <option value="completed">Selesai Ujian</option>
            <option value="flagged_cheating">Terindikasi Pelanggaran</option>
            {!isAllActiveMode && <option value="not_started">Belum Login</option>}
          </select>
        </div>

        <div className="lg:col-span-4">
          <label className="block text-[11px] font-semibold text-slate-500 dark:text-slate-400 mb-1">
            Cari Peserta / Kelas / Mapel
          </label>
          <div className="relative">
            <Search className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-slate-400" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Ketik nama, nomor peserta, kelas..."
              className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 pl-8 pr-3 py-2 text-xs"
            />
          </div>
        </div>
      </div>

      {/* Summary 4-Card Row */}
      {data && (
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
          <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4">
            <div className="flex items-center justify-between text-xs text-slate-500">
              <span>Total Terdaftar</span>
              <Users className="h-4 w-4" />
            </div>
            <p className="mt-2 font-mono text-2xl font-bold tabular-nums">
              {data.summary.total_registered}
            </p>
          </div>
          <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4">
            <div className="flex items-center justify-between text-xs text-blue-600 dark:text-blue-400">
              <span>Sedang Mengerjakan</span>
              <RefreshCw className="h-4 w-4" />
            </div>
            <p className="mt-2 font-mono text-2xl font-bold text-blue-600 dark:text-blue-400 tabular-nums">
              {data.summary.in_progress}
            </p>
          </div>
          <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4">
            <div className="flex items-center justify-between text-xs text-emerald-600 dark:text-emerald-400">
              <span>Selesai Ujian</span>
              <CheckCircle2 className="h-4 w-4" />
            </div>
            <p className="mt-2 font-mono text-2xl font-bold text-emerald-600 dark:text-emerald-400 tabular-nums">
              {data.summary.completed}
            </p>
          </div>
          <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4">
            <div className="flex items-center justify-between text-xs text-rose-600 dark:text-rose-400">
              <span>Terindikasi Pelanggaran</span>
              <ShieldAlert className="h-4 w-4" />
            </div>
            <p className="mt-2 font-mono text-2xl font-bold text-rose-600 dark:text-rose-400 tabular-nums">
              {data.summary.flagged_cheating}
            </p>
          </div>
        </div>
      )}

      {/* Empty Completed Diagnostic & Recovery Banner */}
      {data && emptyCompletedCount > 0 && (
        <div className="rounded-xl border border-amber-300 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/40 p-4 text-xs text-amber-950 dark:text-amber-100">
          <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
            <div className="flex items-start gap-2.5">
              <AlertTriangle className="h-4 w-4 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
              <div className="space-y-1">
                <p className="font-semibold">
                  Terdeteksi {emptyCompletedCount} peserta berstatus Selesai namun belum memiliki
                  jawaban &amp; nilai.
                </p>
                <p className="text-[11px] text-amber-900/90 dark:text-amber-200/90 leading-relaxed">
                  Jika peserta mengerjakan di server/peramban lain yang belum sempat terkirim ke
                  cloud, buka menu <strong>Pengaturan Supabase → Push ke Supabase</strong> di
                  server asal terlebih dahulu. Jika jawaban memang hilang, buka ulang login agar
                  peserta dapat mengerjakan kembali.
                </p>
              </div>
            </div>

            {isAllActiveMode ? (
              <span className="shrink-0 rounded-lg border border-amber-300 dark:border-amber-700 bg-white/70 dark:bg-slate-900/60 px-3 py-1.5 text-[11px] font-medium text-amber-900 dark:text-amber-200">
                Pilih paket ujian spesifik di filter atas untuk Buka Login Massal
              </span>
            ) : !bulkReopenConfirming ? (
              <button
                type="button"
                disabled={bulkReopenBusy}
                onClick={() => setBulkReopenConfirming(true)}
                className="shrink-0 inline-flex items-center gap-1.5 rounded-lg bg-amber-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-amber-700 disabled:opacity-50"
              >
                <Unlock className="h-3.5 w-3.5" />
                Buka Login Massal ({emptyCompletedCount} Peserta)
              </button>
            ) : (
              <div className="shrink-0 flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  disabled={bulkReopenBusy}
                  onClick={() => void handleBulkReopenEmptyCompleted()}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-blue-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-blue-700 disabled:opacity-50"
                >
                  <Unlock className="h-3.5 w-3.5" />
                  {bulkReopenBusy
                    ? 'Membuka Ulang...'
                    : `Ya, Buka Ulang ${emptyCompletedCount} Login`}
                </button>
                <button
                  type="button"
                  disabled={bulkReopenBusy}
                  onClick={() => setBulkReopenConfirming(false)}
                  className="rounded-lg border border-amber-400 dark:border-amber-700 px-3 py-2 text-xs font-semibold text-amber-900 dark:text-amber-200 hover:bg-amber-100 dark:hover:bg-amber-900/40"
                >
                  Batal
                </button>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Monitoring Table */}
      <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-hidden">
        {loading || !data ? (
          <div className="p-8 space-y-3">
            {[1, 2, 3, 4].map((i) => (
              <div key={i} className="h-10 animate-pulse rounded bg-slate-100 dark:bg-slate-800" />
            ))}
          </div>
        ) : filteredRows.length === 0 ? (
          <div className="p-10 text-center text-xs text-slate-500 dark:text-slate-400">
            {isAllActiveMode && data.rows.length === 0
              ? 'Belum ada siswa yang masuk mengerjakan ujian pada paket mana pun.'
              : 'Tidak ada peserta yang sesuai dengan filter pencarian.'}
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="bg-slate-50 dark:bg-slate-800/60 text-slate-600 dark:text-slate-300">
                <tr>
                  <th className="px-5 py-3 font-semibold">No. Peserta</th>
                  <th className="px-5 py-3 font-semibold">Nama Peserta</th>
                  <th className="px-5 py-3 font-semibold">Kelas</th>
                  {isAllActiveMode && <th className="px-5 py-3 font-semibold">Paket Ujian</th>}
                  <th className="px-5 py-3 font-semibold">Status Sesi</th>
                  <th className="px-5 py-3 font-semibold text-right">Progres</th>
                  <th className="px-5 py-3 font-semibold text-right">Pelanggaran Tab</th>
                  <th className="px-5 py-3 font-semibold text-right">Skor</th>
                  <th className="px-5 py-3 font-semibold text-right">Kontrol Proktor</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200 dark:divide-slate-800">
                {filteredRows.map((row) => (
                  <tr
                    key={`${row.exam_id}-${row.participant_id}`}
                    className="hover:bg-slate-50/70 dark:hover:bg-slate-800/40"
                  >
                    <td className="px-5 py-3 font-mono font-semibold">{row.exam_number}</td>
                    <td className="px-5 py-3 font-medium text-slate-900 dark:text-white">
                      {row.full_name}
                    </td>
                    <td className="px-5 py-3">{row.class_name}</td>
                    {isAllActiveMode && (
                      <td className="px-5 py-3 text-slate-700 dark:text-slate-300">
                        {row.subject_name}
                      </td>
                    )}
                    <td className="px-5 py-3 font-semibold">
                      {row.status === 'flagged_cheating' ? (
                        <span className="text-rose-600 dark:text-rose-400">
                          Dicurigai Curang (Terkunci)
                        </span>
                      ) : row.status === 'completed' ? (
                        <span className="text-emerald-600 dark:text-emerald-400">Selesai</span>
                      ) : row.status === 'in_progress' ? (
                        <span className="text-blue-600 dark:text-blue-400">
                          Sedang Mengerjakan
                        </span>
                      ) : (
                        <span className="text-slate-400">Belum Login</span>
                      )}
                    </td>
                    <td className="px-5 py-3 text-right font-mono tabular-nums">
                      {row.session_id ? `${row.answered_count}/${row.total_questions}` : '-'}
                    </td>
                    <td className="px-5 py-3 text-right font-mono tabular-nums">
                      {row.violations_count > 0 ? (
                        <button
                          type="button"
                          onClick={() => setLogModalEntry(row)}
                          className="inline-flex items-center gap-1 font-bold text-rose-600 dark:text-rose-400 hover:underline"
                        >
                          <Eye className="h-3.5 w-3.5" />
                          {row.violations_count}x
                        </button>
                      ) : (
                        <span className="text-slate-400">0x</span>
                      )}
                    </td>
                    <td className="px-5 py-3 text-right font-mono font-bold tabular-nums">
                      {row.final_score !== null ? row.final_score.toFixed(1) : '-'}
                    </td>
                    <td className="px-5 py-3 text-right">
                      {row.session_id ? (
                        <div className="inline-flex items-center gap-1.5">
                          {row.status === 'in_progress' && (
                            <button
                              type="button"
                              disabled={actionBusyId === row.session_id}
                              onClick={() => handleForceFinish(row.session_id!)}
                              className="rounded-md border border-emerald-300 dark:border-emerald-800 px-2.5 py-1 text-[11px] font-semibold text-emerald-700 dark:text-emerald-300 hover:bg-emerald-50 dark:hover:bg-emerald-950/50"
                            >
                              Selesaikan
                            </button>
                          )}
                          {(row.status === 'completed' || row.status === 'flagged_cheating') && (
                            <button
                              type="button"
                              disabled={actionBusyId === row.session_id}
                              onClick={() => handleReopenSession(row.session_id!)}
                              title="Buka ulang akses login tanpa menghapus jawaban tersimpan"
                              className="inline-flex items-center gap-1 rounded-md border border-blue-300 dark:border-blue-800 bg-blue-50 dark:bg-blue-950/40 px-2.5 py-1 text-[11px] font-semibold text-blue-700 dark:text-blue-200 hover:bg-blue-100 dark:hover:bg-blue-900/50"
                            >
                              <Unlock className="h-3 w-3" />
                              Buka Login
                            </button>
                          )}
                          <button
                            type="button"
                            disabled={actionBusyId === row.session_id}
                            onClick={() => handleResetSession(row.session_id!)}
                            title="Reset total dari awal (menghapus semua jawaban)"
                            className="inline-flex items-center gap-1 rounded-md border border-amber-300 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/40 px-2.5 py-1 text-[11px] font-semibold text-amber-800 dark:text-amber-200 hover:bg-amber-100 dark:hover:bg-amber-900/50"
                          >
                            <RotateCcw className="h-3 w-3" />
                            Reset Sesi
                          </button>
                        </div>
                      ) : (
                        <span className="text-[11px] text-slate-400">-</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Violation Logs Modal */}
      {logModalEntry && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/75 p-4"
          role="dialog"
          aria-modal="true"
        >
          <div className="w-full max-w-lg rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-6 shadow-2xl">
            <div className="flex items-center justify-between border-b border-slate-200 dark:border-slate-800 pb-3">
              <div>
                <h3 className="text-sm font-bold">
                  Riwayat Pelanggaran — {logModalEntry.full_name}
                </h3>
                <p className="text-xs font-mono text-slate-500">{logModalEntry.exam_number}</p>
              </div>
              <button
                type="button"
                onClick={() => setLogModalEntry(null)}
                className="rounded-lg p-1 hover:bg-slate-100 dark:hover:bg-slate-800"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="mt-4 space-y-2.5 max-h-72 overflow-y-auto">
              {logModalEntry.violation_logs.map((log, i) => (
                <div
                  key={i}
                  className="rounded-lg border border-rose-200 dark:border-rose-900 bg-rose-50/70 dark:bg-rose-950/40 p-3 text-xs"
                >
                  <div className="flex items-center justify-between font-semibold text-rose-700 dark:text-rose-300">
                    <span>Pelanggaran #{i + 1}</span>
                    <span className="font-mono">{log.duration_seconds} detik</span>
                  </div>
                  <p className="mt-1 text-slate-700 dark:text-slate-200">{log.reason}</p>
                  <p className="mt-1 font-mono text-[11px] text-slate-500">
                    {new Date(log.timestamp).toLocaleString('id-ID')}
                  </p>
                </div>
              ))}
            </div>

            <div className="mt-5 flex flex-wrap justify-end gap-2">
              {logModalEntry.session_id && (
                <>
                  <button
                    type="button"
                    onClick={() => {
                      const sid = logModalEntry.session_id!;
                      setLogModalEntry(null);
                      void handleReopenSession(sid);
                    }}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-blue-600 px-4 py-2 text-xs font-semibold text-white hover:bg-blue-700"
                  >
                    <Unlock className="h-3.5 w-3.5" />
                    Buka Login (Simpan Jawaban)
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      const sid = logModalEntry.session_id!;
                      setLogModalEntry(null);
                      void handleResetSession(sid);
                    }}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-amber-600 px-4 py-2 text-xs font-semibold text-white hover:bg-amber-700"
                  >
                    <RotateCcw className="h-3.5 w-3.5" />
                    Reset Total (Hapus Jawaban)
                  </button>
                </>
              )}
              <button
                type="button"
                onClick={() => setLogModalEntry(null)}
                className="rounded-lg border border-slate-300 dark:border-slate-700 px-4 py-2 text-xs font-semibold"
              >
                Tutup
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
