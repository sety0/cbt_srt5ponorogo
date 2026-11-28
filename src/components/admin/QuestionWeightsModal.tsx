import { CheckCircle2, Scale, Sparkles, X } from 'lucide-react';
import React, { useEffect, useMemo, useState } from 'react';
import { apiFetch } from '../../lib/api';
import type { AdminQuestion } from '../../types/cbt';

interface QuestionWeightsModalProps {
  open: boolean;
  examId: number;
  examTitle: string;
  questions: AdminQuestion[];
  onClose: () => void;
  onSaved: (summaryMessage: string) => void;
}

export const QuestionWeightsModal: React.FC<QuestionWeightsModalProps> = ({
  open,
  examId,
  examTitle,
  questions,
  onClose,
  onSaved,
}) => {
  const [draftWeights, setDraftWeights] = useState<Record<number, string>>({});
  const [uniformWeight, setUniformWeight] = useState<string>('1');
  const [rangeStart, setRangeStart] = useState<string>('1');
  const [rangeEnd, setRangeEnd] = useState<string>('1');
  const [rangeWeight, setRangeWeight] = useState<string>('2');
  const [recalculateResults, setRecalculateResults] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setError(null);
    const initial: Record<number, string> = {};
    let minNum = questions[0]?.question_number ?? 1;
    let maxNum = questions[questions.length - 1]?.question_number ?? 1;
    for (const q of questions) {
      initial[q.id] = String(q.score_weight);
      if (q.question_number < minNum) minNum = q.question_number;
      if (q.question_number > maxNum) maxNum = q.question_number;
    }
    setDraftWeights(initial);
    setRangeStart(String(minNum));
    setRangeEnd(String(maxNum));
  }, [open, questions]);

  const parsedWeights = useMemo(() => {
    return questions.map((q) => {
      const raw = Number(draftWeights[q.id]);
      const valid = Number.isFinite(raw) && raw >= 0.01 && raw <= 999.99;
      return {
        id: q.id,
        question_number: q.question_number,
        value: valid ? Math.round(raw * 100) / 100 : 0,
        valid,
      };
    });
  }, [questions, draftWeights]);

  const totalWeight = useMemo(() => {
    const sum = parsedWeights.reduce((acc, item) => acc + item.value, 0);
    return Math.round(sum * 100) / 100;
  }, [parsedWeights]);

  const hasInvalid = parsedWeights.some((item) => !item.valid);

  if (!open) return null;

  const handleApplyUniform = () => {
    const val = Number(uniformWeight);
    if (!Number.isFinite(val) || val < 0.01 || val > 999.99) {
      setError('Masukkan angka bobot antara 0.01 hingga 999.99.');
      return;
    }
    setError(null);
    const rounded = String(Math.round(val * 100) / 100);
    const next: Record<number, string> = {};
    for (const q of questions) {
      next[q.id] = rounded;
    }
    setDraftWeights(next);
  };

  const handleDistributeTo100 = () => {
    if (questions.length === 0) return;
    setError(null);
    const count = questions.length;
    const base = Math.floor((100 / count) * 100) / 100;
    const remainder = Math.round((100 - base * count) * 100) / 100;
    const next: Record<number, string> = {};
    questions.forEach((q, idx) => {
      const val =
        idx === count - 1
          ? Math.round((base + remainder) * 100) / 100
          : base;
      next[q.id] = String(val);
    });
    setDraftWeights(next);
  };

  const handleApplyRange = () => {
    const start = Number(rangeStart);
    const end = Number(rangeEnd);
    const val = Number(rangeWeight);
    if (!Number.isInteger(start) || !Number.isInteger(end) || start > end) {
      setError('Rentang nomor soal tidak valid. Pastikan nomor awal <= nomor akhir.');
      return;
    }
    if (!Number.isFinite(val) || val < 0.01 || val > 999.99) {
      setError('Masukkan bobot rentang antara 0.01 hingga 999.99.');
      return;
    }
    setError(null);
    const rounded = String(Math.round(val * 100) / 100);
    setDraftWeights((prev) => {
      const next = { ...prev };
      for (const q of questions) {
        if (q.question_number >= start && q.question_number <= end) {
          next[q.id] = rounded;
        }
      }
      return next;
    });
  };

  const handleSave = async () => {
    if (hasInvalid) {
      setError('Pastikan seluruh bobot soal bernilai minimal 0.01 dan maksimal 999.99.');
      return;
    }
    setError(null);
    setSaving(true);
    try {
      const res = await apiFetch<{
        ok: boolean;
        updated_count: number;
        recalculated_count: number;
      }>('/api/admin/questions/weights', {
        method: 'PUT',
        admin: true,
        body: JSON.stringify({
          exam_id: examId,
          recalculate_results: recalculateResults,
          weights: parsedWeights.map((w) => ({
            id: w.id,
            score_weight: w.value,
          })),
        }),
      });
      const recalcInfo =
        res.recalculated_count > 0
          ? ` dan ${res.recalculated_count} hasil nilai siswa telah dihitung ulang`
          : '';
      onSaved(`Bobot ${res.updated_count} butir soal berhasil diperbarui${recalcInfo}.`);
      onClose();
    } catch (err: any) {
      setError(err?.message || 'Gagal menyimpan pembobotan soal.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/75 p-4 backdrop-blur-xs"
      role="dialog"
      aria-modal="true"
    >
      <div className="flex max-h-[90vh] w-full max-w-4xl flex-col overflow-hidden rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 shadow-2xl">
        {/* Header */}
        <div className="flex items-start justify-between gap-4 border-b border-slate-200 dark:border-slate-800 px-6 py-4">
          <div>
            <h2 className="flex items-center gap-2 text-base font-bold text-slate-900 dark:text-white">
              <Scale className="h-4 w-4 text-blue-600 dark:text-blue-400" />
              Atur Pembobotan Per Soal
            </h2>
            <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
              {examTitle} · Skor akhir dihitung proporsional ke skala 0–100:{' '}
              <span className="font-mono font-semibold text-slate-700 dark:text-slate-200">
                (Bobot Diperoleh / Total Bobot) × 100
              </span>
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1.5 text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800"
            aria-label="Tutup modal bobot"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Summary & Bulk Tools */}
        <div className="border-b border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/40 px-6 py-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-4 text-xs">
              <span className="text-slate-600 dark:text-slate-300">
                Jumlah Soal: <strong className="font-mono text-slate-900 dark:text-white">{questions.length}</strong>
              </span>
              <span className="text-slate-600 dark:text-slate-300">
                Total Bobot:{' '}
                <strong
                  className={`font-mono ${
                    Math.abs(totalWeight - 100) < 0.01
                      ? 'text-emerald-600 dark:text-emerald-400'
                      : 'text-blue-600 dark:text-blue-400'
                  }`}
                >
                  {totalWeight.toFixed(2)} poin
                </strong>
              </span>
            </div>

            <button
              type="button"
              onClick={handleDistributeTo100}
              className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-300 dark:border-emerald-800 bg-emerald-50 dark:bg-emerald-950/40 px-3 py-1.5 text-xs font-semibold text-emerald-700 dark:text-emerald-300 hover:bg-emerald-100 dark:hover:bg-emerald-900/50"
            >
              <Sparkles className="h-3.5 w-3.5" />
              Bagi Rata Total = 100
            </button>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-3 text-xs">
            {/* Uniform Weight */}
            <div className="flex flex-wrap items-center gap-2 rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-2.5">
              <span className="font-semibold text-slate-700 dark:text-slate-300 whitespace-nowrap">
                Semua Soal:
              </span>
              <input
                type="number"
                min={0.01}
                max={999.99}
                step="any"
                value={uniformWeight}
                onChange={(e) => setUniformWeight(e.target.value)}
                className="w-20 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-2.5 py-1 font-mono text-xs"
              />
              <button
                type="button"
                onClick={handleApplyUniform}
                className="rounded-md bg-slate-900 dark:bg-slate-100 px-3 py-1 text-xs font-semibold text-white dark:text-slate-900 hover:opacity-90"
              >
                Terapkan
              </button>
            </div>

            {/* Range Weight */}
            <div className="flex flex-wrap items-center gap-2 rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-2.5">
              <span className="font-semibold text-slate-700 dark:text-slate-300 whitespace-nowrap">
                Rentang No.
              </span>
              <input
                type="number"
                min={1}
                value={rangeStart}
                onChange={(e) => setRangeStart(e.target.value)}
                className="w-14 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-2 py-1 font-mono text-xs"
              />
              <span className="text-slate-400">s.d.</span>
              <input
                type="number"
                min={1}
                value={rangeEnd}
                onChange={(e) => setRangeEnd(e.target.value)}
                className="w-14 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-2 py-1 font-mono text-xs"
              />
              <span className="text-slate-500">Bobot:</span>
              <input
                type="number"
                min={0.01}
                max={999.99}
                step="any"
                value={rangeWeight}
                onChange={(e) => setRangeWeight(e.target.value)}
                className="w-16 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-2 py-1 font-mono text-xs"
              />
              <button
                type="button"
                onClick={handleApplyRange}
                className="rounded-md border border-blue-300 dark:border-blue-800 bg-blue-50 dark:bg-blue-950/50 px-3 py-1 text-xs font-semibold text-blue-700 dark:text-blue-300 hover:bg-blue-100"
              >
                Set Rentang
              </button>
            </div>
          </div>

          {error && (
            <div className="rounded-lg border border-rose-300 bg-rose-50 dark:border-rose-800 dark:bg-rose-950/60 px-3 py-2 text-xs text-rose-700 dark:text-rose-200">
              {error}
            </div>
          )}
        </div>

        {/* Per-Question Table */}
        <div className="flex-1 overflow-y-auto px-6 py-4">
          <table className="w-full text-left text-xs">
            <thead className="sticky top-0 bg-slate-50 dark:bg-slate-800 text-slate-600 dark:text-slate-300">
              <tr>
                <th className="px-3 py-2.5 font-semibold w-16">No.</th>
                <th className="px-3 py-2.5 font-semibold">Ringkasan Pertanyaan</th>
                <th className="px-3 py-2.5 font-semibold text-center w-16">Kunci</th>
                <th className="px-3 py-2.5 font-semibold text-right w-32">Bobot Poin</th>
                <th className="px-3 py-2.5 font-semibold text-right w-28">Kontribusi</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-200 dark:divide-slate-800">
              {questions.map((q, idx) => {
                const item = parsedWeights[idx];
                const share =
                  totalWeight > 0 && item.valid ? (item.value / totalWeight) * 100 : 0;
                const cleanText = q.question_text.replace(/\s+/g, ' ').trim();
                return (
                  <tr key={q.id} className="hover:bg-slate-50/70 dark:hover:bg-slate-800/40">
                    <td className="px-3 py-2 font-mono font-bold text-blue-600 dark:text-blue-400">
                      #{q.question_number}
                    </td>
                    <td className="px-3 py-2 text-slate-700 dark:text-slate-200">
                      {cleanText.length > 105 ? `${cleanText.slice(0, 105)}…` : cleanText}
                    </td>
                    <td className="px-3 py-2 text-center font-mono font-bold text-emerald-600 dark:text-emerald-400">
                      {q.correct_answer}
                    </td>
                    <td className="px-3 py-2 text-right">
                      <input
                        type="number"
                        min={0.01}
                        max={999.99}
                        step="any"
                        value={draftWeights[q.id] ?? ''}
                        onChange={(e) =>
                          setDraftWeights((prev) => ({ ...prev, [q.id]: e.target.value }))
                        }
                        className={`w-24 rounded-md border px-2.5 py-1 text-right font-mono text-xs ${
                          item.valid
                            ? 'border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950'
                            : 'border-rose-400 bg-rose-50 dark:border-rose-700 dark:bg-rose-950/40'
                        }`}
                      />
                    </td>
                    <td className="px-3 py-2 text-right font-mono tabular-nums text-slate-500 dark:text-slate-400">
                      {share.toFixed(1)}%
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>

        {/* Footer */}
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-t border-slate-200 dark:border-slate-800 px-6 py-4">
          <label className="inline-flex items-center gap-2 text-xs font-medium text-slate-700 dark:text-slate-300 cursor-pointer">
            <input
              type="checkbox"
              checked={recalculateResults}
              onChange={(e) => setRecalculateResults(e.target.checked)}
              className="h-4 w-4 rounded border-slate-300 text-blue-600"
            />
            <span>Hitung ulang otomatis nilai siswa yang sudah selesai ujian pada paket ini</span>
          </label>

          <div className="flex items-center justify-end gap-2.5 shrink-0">
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg border border-slate-300 dark:border-slate-700 px-4 py-2 text-xs font-semibold text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800"
            >
              Batal
            </button>
            <button
              type="button"
              disabled={saving || hasInvalid || questions.length === 0}
              onClick={() => void handleSave()}
              className="inline-flex items-center gap-1.5 rounded-lg bg-blue-600 px-4 py-2 text-xs font-semibold text-white hover:bg-blue-700 disabled:opacity-50"
            >
              <CheckCircle2 className="h-4 w-4" />
              {saving ? 'Menyimpan...' : 'Simpan Semua Bobot'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
