import { AlertTriangle, CloudUpload, Download, Eye, FileSpreadsheet, FileText, Loader2, RefreshCw, X } from 'lucide-react';
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { GoogleSignInButton } from '../../components/admin/GoogleSignInButton';
import { apiFetch } from '../../lib/api';
import {
  CBT_DRIVE_BACKUP_FOLDER,
  uploadResultsAndAnswersToDrive,
} from '../../lib/drive-recap-sync';
import {
  exportAnswerRecapToExcel,
  exportResultsToExcel,
  exportResultsToPdf,
} from '../../lib/export-utils';
import {
  DriveAuthExpiredError,
  getGoogleDriveAccessToken,
  googleDriveSignIn,
  initGoogleDriveAuth,
} from '../../lib/google-drive';
import type {
  AdminResultRow,
  AnswerRecapQuestion,
  AnswerRecapResponse,
  AnswerRecapRow,
  Exam,
  InstitutionSettings,
} from '../../types/cbt';

export const AdminResultsPage: React.FC = () => {
  const [exams, setExams] = useState<Exam[]>([]);
  const [institution, setInstitution] = useState<InstitutionSettings | null>(null);
  const [results, setResults] = useState<AdminResultRow[]>([]);
  const [selectedExamId, setSelectedExamId] = useState<string>('ALL');
  const [selectedClass, setSelectedClass] = useState<string>('ALL');
  const [loading, setLoading] = useState(true);
  const [exportingAnswers, setExportingAnswers] = useState(false);
  const [recalculating, setRecalculating] = useState(false);
  const [missingNoAnswersCount, setMissingNoAnswersCount] = useState(0);
  const [notice, setNotice] = useState<{ type: 'warning' | 'success'; text: string } | null>(null);

  const [driveToken, setDriveToken] = useState<string | null>(() => getGoogleDriveAccessToken());
  const [driveModalOpen, setDriveModalOpen] = useState(false);
  const [driveUploading, setDriveUploading] = useState(false);
  const [driveSigningIn, setDriveSigningIn] = useState(false);
  const [driveModalError, setDriveModalError] = useState<string | null>(null);

  const [detailLoading, setDetailLoading] = useState(false);
  const [detailModal, setDetailModal] = useState<{
    exam: AnswerRecapResponse['exam'];
    questions: AnswerRecapQuestion[];
    student: AnswerRecapRow;
  } | null>(null);

  const loadResults = useCallback(async (examFilter: string, classFilter: string) => {
    setLoading(true);
    try {
      const params = new URLSearchParams();
      if (examFilter !== 'ALL') params.set('exam_id', examFilter);
      if (classFilter !== 'ALL') params.set('class_name', classFilter);
      const res = await apiFetch<{
        results: AdminResultRow[];
        missing_results_no_answers_count?: number;
      }>(
        `/api/admin/results?${params.toString()}`,
        { admin: true }
      );
      setResults(res.results);
      setMissingNoAnswersCount(Number(res.missing_results_no_answers_count || 0));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    Promise.all([
      apiFetch<{ exams: Exam[] }>('/api/admin/exams', { admin: true }),
      apiFetch<{ settings: InstitutionSettings }>('/api/admin/settings', { admin: true }),
    ]).then(([exRes, setRes]) => {
      setExams(exRes.exams);
      setInstitution(setRes.settings);
    });
    void loadResults('ALL', 'ALL');
  }, [loadResults]);

  useEffect(() => {
    const unsub = initGoogleDriveAuth(
      (_user, token) => {
        setDriveToken(token);
      },
      () => {
        setDriveToken(null);
      }
    );
    return () => unsub();
  }, []);

  const classOptions = useMemo(() => {
    const s = new Set(results.map((r) => r.class_name));
    return ['ALL', ...Array.from(s).sort()];
  }, [results]);

  const stats = useMemo(() => {
    if (results.length === 0) {
      return { avg: 0, passed: 0, passRate: 0, highest: 0 };
    }
    const sum = results.reduce((acc, r) => acc + r.final_score, 0);
    const passed = results.filter((r) => r.passing_status === 'LULUS').length;
    const highest = Math.max(...results.map((r) => r.final_score));
    return {
      avg: sum / results.length,
      passed,
      passRate: (passed / results.length) * 100,
      highest,
    };
  }, [results]);

  const activeExamLabel =
    selectedExamId === 'ALL'
      ? 'Semua Paket Ujian'
      : exams.find((e) => String(e.id) === selectedExamId)?.title || 'Paket Ujian';

  const handleExportAnswerMatrix = async () => {
    setNotice(null);
    let targetExamId = selectedExamId !== 'ALL' ? Number(selectedExamId) : 0;

    if (!targetExamId) {
      const uniqueExamIds = Array.from(new Set(results.map((r) => r.exam_id)));
      if (uniqueExamIds.length === 1) {
        targetExamId = uniqueExamIds[0];
      } else {
        setNotice({
          type: 'warning',
          text: 'Pilih salah satu Paket Ujian pada dropdown "Filter Paket Ujian" terlebih dahulu untuk mengunduh matriks jawaban per soal.',
        });
        return;
      }
    }

    setExportingAnswers(true);
    try {
      const params = new URLSearchParams({ exam_id: String(targetExamId) });
      if (selectedClass !== 'ALL') {
        params.set('class_name', selectedClass);
      }
      const recap = await apiFetch<AnswerRecapResponse>(
        `/api/admin/results/answer-recap?${params.toString()}`,
        { admin: true }
      );
      if (recap.rows.length === 0) {
        setNotice({
          type: 'warning',
          text: 'Belum ada data jawaban peserta untuk filter ujian dan kelas ini.',
        });
        return;
      }
      exportAnswerRecapToExcel(
        recap,
        selectedClass === 'ALL' ? 'Semua_Kelas' : selectedClass
      );
    } catch (err: any) {
      setNotice({
        type: 'warning',
        text: err?.message || 'Gagal menyiapkan ekspor rekapan jawaban per soal.',
      });
    } finally {
      setExportingAnswers(false);
    }
  };

  const handleRecalculateScores = async () => {
    setNotice(null);
    setRecalculating(true);
    try {
      const payload =
        selectedExamId !== 'ALL' ? { exam_id: Number(selectedExamId) } : {};
      const res = await apiFetch<{
        ok: boolean;
        recalculated_count: number;
        skipped_no_answers: number;
        cloud_synced: boolean;
      }>('/api/admin/results/recalculate', {
        method: 'POST',
        admin: true,
        body: JSON.stringify(payload),
      });
      await loadResults(selectedExamId, selectedClass);
      const cloudInfo = res.cloud_synced ? ' dan disinkronkan ke Supabase' : '';
      const skipInfo =
        res.skipped_no_answers > 0
          ? ` (${res.skipped_no_answers} sesi tanpa rincian jawaban dilewati agar nilai lama tetap aman)`
          : '';
      setNotice({
        type: 'success',
        text: `Sinkronisasi selesai: ${res.recalculated_count} hasil peserta pada ${activeExamLabel} dihitung ulang sesuai kunci jawaban terbaru${cloudInfo}${skipInfo}.`,
      });
    } catch (err: any) {
      setNotice({
        type: 'warning',
        text: err?.message || 'Gagal menyinkronkan nilai dengan kunci jawaban terbaru.',
      });
    } finally {
      setRecalculating(false);
    }
  };

  const handleOpenStudentDetail = async (row: AdminResultRow) => {
    setNotice(null);
    setDetailLoading(true);
    try {
      const params = new URLSearchParams({ exam_id: String(row.exam_id) });
      const recap = await apiFetch<AnswerRecapResponse>(
        `/api/admin/results/answer-recap?${params.toString()}`,
        { admin: true }
      );
      const studentRow = recap.rows.find((item) => item.result_id === row.result_id);
      if (!studentRow) {
        setNotice({
          type: 'warning',
          text: 'Rincian jawaban peserta tidak ditemukan.',
        });
        return;
      }
      setDetailModal({
        exam: recap.exam,
        questions: recap.questions,
        student: studentRow,
      });
    } catch (err: any) {
      setNotice({
        type: 'warning',
        text: err?.message || 'Gagal memuat rincian jawaban peserta.',
      });
    } finally {
      setDetailLoading(false);
    }
  };

  const handleOpenDriveModal = () => {
    setDriveModalError(null);
    setDriveToken(getGoogleDriveAccessToken());
    setDriveModalOpen(true);
  };

  const handleDriveSignIn = async () => {
    setDriveModalError(null);
    setDriveSigningIn(true);
    try {
      const { accessToken } = await googleDriveSignIn();
      setDriveToken(accessToken);
    } catch (err: any) {
      setDriveModalError(err?.message || 'Gagal login ke akun Google Drive.');
    } finally {
      setDriveSigningIn(false);
    }
  };

  const handleConfirmUploadToDrive = async () => {
    if (!driveToken) {
      setDriveModalError('Silakan hubungkan akun Google Drive terlebih dahulu.');
      return;
    }
    setDriveModalError(null);
    setDriveUploading(true);
    try {
      const scopeLabel =
        selectedClass === 'ALL'
          ? activeExamLabel
          : `${activeExamLabel}_${selectedClass}`;
      const res = await uploadResultsAndAnswersToDrive({
        accessToken: driveToken,
        examId: selectedExamId,
        className: selectedClass,
        examLabel: scopeLabel,
        mode: 'manual',
      });
      setDriveModalOpen(false);
      setNotice({
        type: 'success',
        text: `Rekap Nilai & Jawaban (${res.resultCount} peserta, ${res.examCount} paket ujian) berhasil diunggah ke Google Drive (${CBT_DRIVE_BACKUP_FOLDER}/${res.file.name}).`,
      });
    } catch (err: any) {
      if (err instanceof DriveAuthExpiredError) {
        setDriveToken(null);
      }
      setDriveModalError(err?.message || 'Gagal mengunggah rekap nilai dan jawaban ke Google Drive.');
    } finally {
      setDriveUploading(false);
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h1 className="text-xl font-bold text-slate-900 dark:text-white">
            Rekapitulasi & Ekspor Nilai
          </h1>
          <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
            Matriks nilai resmi peserta ujian, rekapan jawaban per butir soal, dan ekspor langsung
            ke Excel (.xlsx) serta PDF siap cetak.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <button
            type="button"
            disabled={results.length === 0 || recalculating}
            onClick={() => void handleRecalculateScores()}
            className="inline-flex items-center gap-1.5 rounded-lg border border-amber-300 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/50 px-4 py-2 text-xs font-semibold text-amber-800 dark:text-amber-200 hover:bg-amber-100 dark:hover:bg-amber-900/50 disabled:opacity-40 whitespace-nowrap"
          >
            <RefreshCw className={`h-4 w-4 ${recalculating ? 'animate-spin' : ''}`} />
            {recalculating ? 'Menyinkronkan...' : 'Sinkronkan Nilai & Kunci'}
          </button>
          <button
            type="button"
            disabled={results.length === 0 || exportingAnswers}
            onClick={() => void handleExportAnswerMatrix()}
            className="inline-flex items-center gap-1.5 rounded-lg border border-blue-300 dark:border-blue-800 bg-blue-50 dark:bg-blue-950/50 px-4 py-2 text-xs font-semibold text-blue-700 dark:text-blue-300 hover:bg-blue-100 dark:hover:bg-blue-900/50 disabled:opacity-40 whitespace-nowrap"
          >
            <FileSpreadsheet className="h-4 w-4" />
            {exportingAnswers ? 'Menyiapkan Rekap...' : 'Rekap Jawaban Per Soal (.xlsx)'}
          </button>
          <button
            type="button"
            disabled={results.length === 0}
            onClick={() =>
              exportResultsToExcel(
                results,
                `Rekap_Nilai_${activeExamLabel.replace(/\s+/g, '_')}.xlsx`
              )
            }
            className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-300 dark:border-emerald-800 bg-emerald-50 dark:bg-emerald-950/50 px-4 py-2 text-xs font-semibold text-emerald-700 dark:text-emerald-300 hover:bg-emerald-100 disabled:opacity-40 whitespace-nowrap"
          >
            <FileSpreadsheet className="h-4 w-4" />
            Ekspor Excel (.xlsx)
          </button>
          <button
            type="button"
            disabled={results.length === 0}
            onClick={handleOpenDriveModal}
            className="inline-flex items-center gap-1.5 rounded-lg border border-indigo-300 dark:border-indigo-800 bg-indigo-50 dark:bg-indigo-950/50 px-4 py-2 text-xs font-semibold text-indigo-700 dark:text-indigo-300 hover:bg-indigo-100 dark:hover:bg-indigo-900/50 disabled:opacity-40 whitespace-nowrap"
          >
            <CloudUpload className="h-4 w-4" />
            Kirim ke Google Drive
          </button>
          <button
            type="button"
            disabled={results.length === 0}
            onClick={() => exportResultsToPdf(results, institution, activeExamLabel)}
            className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 dark:bg-slate-100 px-4 py-2 text-xs font-semibold text-white dark:text-slate-900 hover:opacity-90 disabled:opacity-40 whitespace-nowrap"
          >
            <FileText className="h-4 w-4" />
            Cetak Laporan PDF
          </button>
        </div>
      </div>

      {notice && (
        <div
          className={
            notice.type === 'success'
              ? 'rounded-xl border border-emerald-300 dark:border-emerald-800 bg-emerald-50 dark:bg-emerald-950/40 px-4 py-3 text-xs font-medium text-emerald-900 dark:text-emerald-200 flex items-center justify-between gap-3'
              : 'rounded-xl border border-amber-300 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/40 px-4 py-3 text-xs font-medium text-amber-900 dark:text-amber-200 flex items-center justify-between gap-3'
          }
        >
          <span>{notice.text}</span>
          <button
            type="button"
            onClick={() => setNotice(null)}
            className={
              notice.type === 'success'
                ? 'rounded p-1 hover:bg-emerald-200/50 dark:hover:bg-emerald-900/50'
                : 'rounded p-1 hover:bg-amber-200/50 dark:hover:bg-amber-900/50'
            }
            aria-label="Tutup pemberitahuan"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {/* Filters */}
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4">
        <div>
          <label className="block text-[11px] font-semibold text-slate-500 mb-1">
            Filter Paket Ujian
          </label>
          <select
            value={selectedExamId}
            onChange={(e) => {
              const val = e.target.value;
              setNotice(null);
              setSelectedExamId(val);
              void loadResults(val, selectedClass);
            }}
            className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-xs font-medium"
          >
            <option value="ALL">Semua Paket Ujian</option>
            {exams.map((ex) => (
              <option key={ex.id} value={String(ex.id)}>
                {ex.subject_name} — {ex.title}
              </option>
            ))}
          </select>
        </div>
        <div>
          <label className="block text-[11px] font-semibold text-slate-500 mb-1">
            Filter Kelas / Rombel
          </label>
          <select
            value={selectedClass}
            onChange={(e) => {
              const val = e.target.value;
              setNotice(null);
              setSelectedClass(val);
              void loadResults(selectedExamId, val);
            }}
            className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-xs font-medium"
          >
            {classOptions.map((c) => (
              <option key={c} value={c}>
                {c === 'ALL' ? 'Semua Kelas' : c}
              </option>
            ))}
          </select>
        </div>
      </div>

      {/* KPI Strip */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4">
          <p className="text-xs text-slate-500">Jumlah Nilai Masuk</p>
          <p className="mt-1.5 font-mono text-2xl font-bold tabular-nums">{results.length}</p>
        </div>
        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4">
          <p className="text-xs text-slate-500">Rata-Rata Skor</p>
          <p className="mt-1.5 font-mono text-2xl font-bold tabular-nums">
            {stats.avg.toFixed(2)}
          </p>
        </div>
        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4">
          <p className="text-xs text-slate-500">Persentase Tuntas KKM</p>
          <p className="mt-1.5 font-mono text-2xl font-bold text-emerald-600 dark:text-emerald-400 tabular-nums">
            {stats.passRate.toFixed(1)}%
          </p>
        </div>
        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4">
          <p className="text-xs text-slate-500">Nilai Tertinggi</p>
          <p className="mt-1.5 font-mono text-2xl font-bold text-blue-600 dark:text-blue-400 tabular-nums">
            {stats.highest.toFixed(2)}
          </p>
        </div>
      </div>

      {missingNoAnswersCount > 0 && (
        <div className="rounded-xl border border-amber-300 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/40 px-4 py-3 text-xs text-amber-950 dark:text-amber-100 flex items-start gap-2.5">
          <AlertTriangle className="h-4 w-4 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
          <div className="space-y-1">
            <p className="font-semibold">
              Ada {missingNoAnswersCount} sesi peserta berstatus Selesai pada filter ini yang belum
              memiliki data jawaban &amp; nilai.
            </p>
            <p className="text-[11px] text-amber-900/90 dark:text-amber-200/90 leading-relaxed">
              Jika peserta mengerjakan dari server lain yang belum tersinkron, jalankan{' '}
              <strong>Push ke Supabase</strong> dari menu <strong>Pengaturan Supabase</strong> pada
              server asal tersebut. Jika jawaban tidak tersedia, buka menu{' '}
              <strong>Monitoring Live</strong>, pilih paket ujian terkait, lalu gunakan tombol{' '}
              <strong>Buka Login Massal</strong> agar peserta dapat mengerjakan ulang.
            </p>
          </div>
        </div>
      )}

      {/* Table */}
      <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-hidden">
        {loading ? (
          <div className="p-8 space-y-3">
            {[1, 2, 3].map((i) => (
              <div key={i} className="h-10 animate-pulse rounded bg-slate-100 dark:bg-slate-800" />
            ))}
          </div>
        ) : results.length === 0 ? (
          <div className="p-10 text-center text-xs text-slate-500">
            <Download className="mx-auto h-7 w-7 text-slate-300 mb-2" />
            Belum ada hasil ujian yang tersimpan untuk filter ini.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="bg-slate-50 dark:bg-slate-800/60 text-slate-600 dark:text-slate-300">
                <tr>
                  <th className="px-4 py-3 font-semibold">No. Peserta</th>
                  <th className="px-4 py-3 font-semibold">Nama Lengkap</th>
                  <th className="px-4 py-3 font-semibold">Kelas</th>
                  <th className="px-4 py-3 font-semibold">Mata Pelajaran</th>
                  <th className="px-4 py-3 font-semibold text-right">Benar</th>
                  <th className="px-4 py-3 font-semibold text-right">Salah</th>
                  <th className="px-4 py-3 font-semibold text-right">Kosong</th>
                  <th className="px-4 py-3 font-semibold text-right">Skor Akhir</th>
                  <th className="px-4 py-3 font-semibold">Kelulusan</th>
                  <th className="px-4 py-3 font-semibold">Integritas</th>
                  <th className="px-4 py-3 font-semibold text-right">Jawaban</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200 dark:divide-slate-800">
                {results.map((r) => (
                  <tr key={r.result_id} className="hover:bg-slate-50/70 dark:hover:bg-slate-800/40">
                    <td className="px-4 py-3 font-mono font-semibold">{r.exam_number}</td>
                    <td className="px-4 py-3 font-medium text-slate-900 dark:text-white">
                      {r.full_name}
                    </td>
                    <td className="px-4 py-3">{r.class_name}</td>
                    <td className="px-4 py-3">{r.subject_name}</td>
                    <td className="px-4 py-3 text-right font-mono tabular-nums text-emerald-600">
                      {r.total_correct}
                    </td>
                    <td className="px-4 py-3 text-right font-mono tabular-nums text-rose-600">
                      {r.total_wrong}
                    </td>
                    <td className="px-4 py-3 text-right font-mono tabular-nums text-slate-500">
                      {r.total_empty}
                    </td>
                    <td className="px-4 py-3 text-right font-mono font-bold tabular-nums">
                      {r.final_score.toFixed(2)}
                    </td>
                    <td className="px-4 py-3 font-semibold">
                      {r.passing_status === 'LULUS' ? (
                        <span className="text-emerald-600 dark:text-emerald-400">LULUS</span>
                      ) : (
                        <span className="text-rose-600 dark:text-rose-400">BELUM LULUS</span>
                      )}
                    </td>
                    <td className="px-4 py-3">
                      {r.session_status === 'flagged_cheating' ? (
                        <span className="text-rose-600 dark:text-rose-400 font-semibold">
                          Curang ({r.violations_count}x)
                        </span>
                      ) : (
                        <span className="text-slate-500">Normal ({r.violations_count}x)</span>
                      )}
                    </td>
                    <td className="px-4 py-3 text-right">
                      <button
                        type="button"
                        disabled={detailLoading}
                        onClick={() => void handleOpenStudentDetail(r)}
                        className="inline-flex items-center gap-1 rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-2.5 py-1 text-[11px] font-semibold text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-50"
                      >
                        <Eye className="h-3.5 w-3.5" />
                        Detail
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Per-Student Answer Breakdown Modal */}
      {detailModal && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/75 p-4"
          role="dialog"
          aria-modal="true"
        >
          <div className="w-full max-w-4xl max-h-[88vh] flex flex-col rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 shadow-2xl overflow-hidden">
            <div className="flex items-start justify-between gap-4 border-b border-slate-200 dark:border-slate-800 px-6 py-4">
              <div>
                <h3 className="text-base font-bold text-slate-900 dark:text-white">
                  Rincian Jawaban Per Soal — {detailModal.student.full_name}
                </h3>
                <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
                  <span className="font-mono font-semibold">{detailModal.student.exam_number}</span>{' '}
                  · {detailModal.student.class_name} · {detailModal.exam.subject_name} (
                  {detailModal.exam.title})
                </p>
              </div>
              <button
                type="button"
                onClick={() => setDetailModal(null)}
                className="rounded-lg p-1.5 text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800"
                aria-label="Tutup detail jawaban"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-800/40 px-6 py-3 text-xs">
              <div>
                <span className="text-slate-500">Skor Akhir: </span>
                <strong className="font-mono text-slate-900 dark:text-white">
                  {detailModal.student.final_score.toFixed(2)}
                </strong>
              </div>
              <div>
                <span className="text-slate-500">Benar: </span>
                <strong className="font-mono text-emerald-600 dark:text-emerald-400">
                  {detailModal.student.total_correct}
                </strong>
              </div>
              <div>
                <span className="text-slate-500">Salah: </span>
                <strong className="font-mono text-rose-600 dark:text-rose-400">
                  {detailModal.student.total_wrong}
                </strong>
              </div>
              <div>
                <span className="text-slate-500">Kosong: </span>
                <strong className="font-mono text-slate-600 dark:text-slate-300">
                  {detailModal.student.total_empty}
                </strong>
              </div>
            </div>

            <div className="flex-1 overflow-y-auto px-6 py-4">
              <table className="w-full text-left text-xs">
                <thead className="sticky top-0 bg-slate-50 dark:bg-slate-800 text-slate-600 dark:text-slate-300">
                  <tr>
                    <th className="px-3 py-2.5 font-semibold w-14">No.</th>
                    <th className="px-3 py-2.5 font-semibold">Ringkasan Pertanyaan</th>
                    <th className="px-3 py-2.5 font-semibold text-center w-20">Kunci</th>
                    <th className="px-3 py-2.5 font-semibold text-center w-28">Jawaban Siswa</th>
                    <th className="px-3 py-2.5 font-semibold text-center w-24">Status</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200 dark:divide-slate-800">
                  {detailModal.questions.map((q, idx) => {
                    const selected = detailModal.student.answers[idx];
                    const isEmpty = !selected;
                    const isCorrect = !isEmpty && selected === q.correct_answer;
                    const cleanSnippet = q.question_text.replace(/\s+/g, ' ').trim();
                    return (
                      <tr key={q.id} className="hover:bg-slate-50/70 dark:hover:bg-slate-800/40">
                        <td className="px-3 py-2.5 font-mono font-semibold">#{q.question_number}</td>
                        <td className="px-3 py-2.5 text-slate-700 dark:text-slate-200">
                          {cleanSnippet.length > 130
                            ? `${cleanSnippet.slice(0, 130)}…`
                            : cleanSnippet}
                        </td>
                        <td className="px-3 py-2.5 text-center font-mono font-bold text-slate-900 dark:text-white">
                          {q.correct_answer}
                        </td>
                        <td className="px-3 py-2.5 text-center font-mono font-bold">
                          {selected || '-'}
                        </td>
                        <td className="px-3 py-2.5 text-center font-semibold">
                          {isEmpty ? (
                            <span className="text-slate-500">Kosong</span>
                          ) : isCorrect ? (
                            <span className="text-emerald-600 dark:text-emerald-400">Benar</span>
                          ) : (
                            <span className="text-rose-600 dark:text-rose-400">Salah</span>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            <div className="flex items-center justify-end gap-2 border-t border-slate-200 dark:border-slate-800 px-6 py-3.5">
              <button
                type="button"
                onClick={() => setDetailModal(null)}
                className="rounded-lg bg-slate-900 dark:bg-slate-100 px-4 py-2 text-xs font-semibold text-white dark:text-slate-900 hover:opacity-90"
              >
                Tutup
              </button>
            </div>
          </div>
        </div>
      )}
      {/* Google Drive Upload Confirmation Modal */}
      {driveModalOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/75 p-4"
          role="dialog"
          aria-modal="true"
        >
          <div className="w-full max-w-md rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 shadow-2xl overflow-hidden">
            <div className="flex items-start justify-between gap-3 border-b border-slate-200 dark:border-slate-800 px-5 py-4">
              <div>
                <h3 className="text-sm font-bold text-slate-900 dark:text-white">
                  Konfirmasi Unggah ke Google Drive
                </h3>
                <p className="mt-0.5 text-[11px] text-slate-500 dark:text-slate-400">
                  File Excel gabungan (Rekap Nilai + Jawaban Per Soal + Skor Butir + Analisis Butir)
                  akan disimpan ke akun Google Drive Anda.
                </p>
              </div>
              <button
                type="button"
                disabled={driveUploading || driveSigningIn}
                onClick={() => setDriveModalOpen(false)}
                className="rounded-lg p-1 text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-40"
                aria-label="Tutup dialog Google Drive"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="p-5 space-y-4 text-xs">
              <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-800/50 p-3.5 space-y-1.5">
                <div className="flex justify-between gap-2">
                  <span className="text-slate-500">Folder Tujuan</span>
                  <span className="font-semibold text-slate-900 dark:text-white text-right">
                    {CBT_DRIVE_BACKUP_FOLDER}
                  </span>
                </div>
                <div className="flex justify-between gap-2">
                  <span className="text-slate-500">Filter Paket Ujian</span>
                  <span className="font-semibold text-slate-900 dark:text-white text-right">
                    {activeExamLabel}
                  </span>
                </div>
                <div className="flex justify-between gap-2">
                  <span className="text-slate-500">Filter Kelas</span>
                  <span className="font-semibold text-slate-900 dark:text-white text-right">
                    {selectedClass === 'ALL' ? 'Semua Kelas' : selectedClass}
                  </span>
                </div>
                <div className="flex justify-between gap-2">
                  <span className="text-slate-500">Jumlah Data</span>
                  <span className="font-mono font-semibold text-slate-900 dark:text-white">
                    {results.length} peserta
                  </span>
                </div>
              </div>

              {driveModalError && (
                <div className="rounded-lg border border-rose-300 dark:border-rose-800 bg-rose-50 dark:bg-rose-950/40 px-3 py-2 text-[11px] font-medium text-rose-700 dark:text-rose-300">
                  {driveModalError}
                </div>
              )}

              {!driveToken ? (
                <div className="space-y-3 rounded-lg border border-amber-200 dark:border-amber-900/60 bg-amber-50/70 dark:bg-amber-950/30 p-3.5">
                  <p className="text-[11px] text-amber-900 dark:text-amber-200">
                    Akun Google Drive belum terhubung pada sesi browser ini. Silakan login Google
                    terlebih dahulu untuk melanjutkan unggahan.
                  </p>
                  <GoogleSignInButton
                    onClick={() => void handleDriveSignIn()}
                    loading={driveSigningIn}
                    label="Hubungkan Google Drive"
                  />
                </div>
              ) : (
                <p className="text-[11px] text-slate-500 dark:text-slate-400">
                  Klik <strong>Konfirmasi &amp; Kirim ke Drive</strong> untuk membuat file `.xlsx` baru
                  berisi ringkasan nilai sekaligus rincian jawaban per anak per soal.
                </p>
              )}
            </div>

            <div className="flex items-center justify-end gap-2 border-t border-slate-200 dark:border-slate-800 px-5 py-3.5">
              <button
                type="button"
                disabled={driveUploading || driveSigningIn}
                onClick={() => setDriveModalOpen(false)}
                className="rounded-lg border border-slate-300 dark:border-slate-700 px-3.5 py-2 text-xs font-semibold text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-40"
              >
                Batal
              </button>
              {driveToken && (
                <button
                  type="button"
                  disabled={driveUploading || results.length === 0}
                  onClick={() => void handleConfirmUploadToDrive()}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-4 py-2 text-xs font-semibold text-white hover:bg-indigo-700 disabled:opacity-50"
                >
                  {driveUploading ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <CloudUpload className="h-3.5 w-3.5" />
                  )}
                  {driveUploading ? 'Mengunggah...' : 'Konfirmasi & Kirim ke Drive'}
                </button>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

