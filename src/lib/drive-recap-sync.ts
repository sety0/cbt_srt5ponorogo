import * as XLSX from 'xlsx';
import type { AdminResultRow, AnswerRecapResponse } from '../types/cbt';
import { apiFetch } from './api';
import { buildCombinedResultsAndRecapWorkbook } from './export-utils';
import {
  findOrCreateDriveFolder,
  uploadFileToDrive,
  upsertFileInDriveFolder,
  XLSX_MIME,
  type DriveFileItem,
} from './google-drive';

export const CBT_DRIVE_BACKUP_FOLDER = 'CBT Sekolah - Backup & Arsip';

export function buildResultsFingerprint(
  results: AdminResultRow[],
  examId: string,
  className = 'ALL',
  date = 'ALL'
): string {
  const latest = results.reduce((max, r) => (r.completed_at > max ? r.completed_at : max), '');
  const sum = results.reduce((acc, r) => acc + Number(r.final_score || 0), 0).toFixed(2);
  const ids = results
    .map((r) => r.result_id)
    .sort((a, b) => a - b)
    .join(',');
  return `${examId}|${className}|${date}|${results.length}|${latest}|${sum}|${ids}`;
}

export async function fetchResultsAndRecaps(params: {
  examId: string;
  className?: string;
  date?: string;
}): Promise<{
  results: AdminResultRow[];
  recaps: AnswerRecapResponse[];
  fingerprint: string;
}> {
  const query = new URLSearchParams();
  if (params.examId !== 'ALL') {
    query.set('exam_id', params.examId);
  }
  if (params.className && params.className !== 'ALL') {
    query.set('class_name', params.className);
  }
  if (params.date && params.date !== 'ALL') {
    query.set('date', params.date);
  }

  const resData = await apiFetch<{ results: AdminResultRow[] }>(
    `/api/admin/results?${query.toString()}`,
    { admin: true }
  );

  const results = resData.results;
  const distinctExamIds = Array.from(new Set(results.map((r) => r.exam_id)));

  const recaps: AnswerRecapResponse[] = [];
  for (const exId of distinctExamIds) {
    const recapParams = new URLSearchParams({ exam_id: String(exId) });
    if (params.className && params.className !== 'ALL') {
      recapParams.set('class_name', params.className);
    }
    if (params.date && params.date !== 'ALL') {
      recapParams.set('date', params.date);
    }
    const recap = await apiFetch<AnswerRecapResponse>(
      `/api/admin/results/answer-recap?${recapParams.toString()}`,
      { admin: true }
    );
    if (recap.rows.length > 0) {
      recaps.push(recap);
    }
  }

  return {
    results,
    recaps,
    fingerprint: buildResultsFingerprint(
      results,
      params.examId,
      params.className || 'ALL',
      params.date || 'ALL'
    ),
  };
}

export async function uploadResultsAndAnswersToDrive(params: {
  accessToken: string;
  examId: string;
  className?: string;
  date?: string;
  examLabel?: string;
  mode?: 'manual' | 'auto';
}): Promise<{
  file: DriveFileItem;
  updated: boolean;
  resultCount: number;
  examCount: number;
  fingerprint: string;
}> {
  const { results, recaps, fingerprint } = await fetchResultsAndRecaps({
    examId: params.examId,
    className: params.className,
    date: params.date,
  });

  if (results.length === 0) {
    throw new Error('Belum ada data hasil ujian yang selesai untuk diunggah ke Google Drive.');
  }

  const workbook = buildCombinedResultsAndRecapWorkbook(results, recaps);
  const xlsxBuffer = XLSX.write(workbook, { type: 'array', bookType: 'xlsx' }) as ArrayBuffer;

  const folder = await findOrCreateDriveFolder(params.accessToken, CBT_DRIVE_BACKUP_FOLDER);
  const safeScope = (
    params.examLabel ||
    (params.examId === 'ALL' ? 'Semua_Ujian' : `Ujian_${params.examId}`)
  )
    .replace(/[^a-zA-Z0-9_-]+/g, '_')
    .slice(0, 40);

  if (params.mode === 'auto') {
    const filename = `Auto_Rekap_Nilai_dan_Jawaban_${safeScope}.xlsx`;
    const res = await upsertFileInDriveFolder({
      accessToken: params.accessToken,
      name: filename,
      mimeType: XLSX_MIME,
      content: xlsxBuffer,
      folderId: folder.id,
    });
    return {
      file: res.file,
      updated: res.updated,
      resultCount: results.length,
      examCount: recaps.length,
      fingerprint,
    };
  }

  const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');
  const filename = `Rekap_Nilai_dan_Jawaban_${safeScope}_${stamp}.xlsx`;
  const created = await uploadFileToDrive({
    accessToken: params.accessToken,
    name: filename,
    mimeType: XLSX_MIME,
    content: xlsxBuffer,
    folderId: folder.id,
  });

  return {
    file: created,
    updated: false,
    resultCount: results.length,
    examCount: recaps.length,
    fingerprint,
  };
}
