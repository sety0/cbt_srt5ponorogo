import jsPDF from 'jspdf';
import autoTable from 'jspdf-autotable';
import * as XLSX from 'xlsx';
import defaultSchoolLogo from '../assets/images/regenerated_image_1794889064827.png';
import type {
  AdminResultRow,
  AnswerRecapResponse,
  DateRecapSummary,
  DateSubjectRecapRow,
  InstitutionSettings,
  Participant,
  StudentResultResponse,
} from '../types/cbt';

interface LoadedPdfImage {
  dataUrl: string;
  width: number;
  height: number;
}

function loadImageElement(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    if (!src.startsWith('data:')) {
      img.crossOrigin = 'anonymous';
    }
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error(`Gagal memuat gambar: ${src}`));
    img.src = src;
  });
}

async function loadLogoForPdf(logoUrl?: string | null): Promise<LoadedPdfImage | null> {
  const normalized = (logoUrl || '').trim();
  const candidates: string[] = [];

  if (
    !normalized ||
    normalized === '/src/assets/images/regenerated_image_1794889064827.png'
  ) {
    candidates.push(defaultSchoolLogo);
  } else {
    candidates.push(normalized, defaultSchoolLogo);
  }

  for (const src of candidates) {
    try {
      const img = await loadImageElement(src);
      const natW = img.naturalWidth || 256;
      const natH = img.naturalHeight || 256;
      const maxDim = 512;
      const scale = Math.min(1, maxDim / Math.max(natW, natH));
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(natW * scale));
      canvas.height = Math.max(1, Math.round(natH * scale));
      const ctx = canvas.getContext('2d');
      if (!ctx) continue;
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      return {
        dataUrl: canvas.toDataURL('image/png'),
        width: canvas.width,
        height: canvas.height,
      };
    } catch {
      // Fallback ke kandidat logo berikutnya
    }
  }
  return null;
}

function fitTextSingleLine(doc: jsPDF, text: string, maxWidthMm: number): string {
  const safe = text || '-';
  if (doc.getTextWidth(safe) <= maxWidthMm) return safe;
  let trimmed = safe;
  while (trimmed.length > 1 && doc.getTextWidth(`${trimmed}…`) > maxWidthMm) {
    trimmed = trimmed.slice(0, -1);
  }
  return `${trimmed}…`;
}

const WIB_TIMEZONE = 'Asia/Jakarta';

const wibDateKeyFormatter = new Intl.DateTimeFormat('en-CA', {
  timeZone: WIB_TIMEZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

const wibDateLongFormatter = new Intl.DateTimeFormat('id-ID', {
  timeZone: WIB_TIMEZONE,
  weekday: 'long',
  day: 'numeric',
  month: 'long',
  year: 'numeric',
});

const wibDateShortFormatter = new Intl.DateTimeFormat('id-ID', {
  timeZone: WIB_TIMEZONE,
  day: '2-digit',
  month: 'short',
  year: 'numeric',
});

const wibDateCompactFormatter = new Intl.DateTimeFormat('id-ID', {
  timeZone: WIB_TIMEZONE,
  weekday: 'short',
  day: 'numeric',
  month: 'short',
  year: 'numeric',
});

const wibTimeFormatter = new Intl.DateTimeFormat('id-ID', {
  timeZone: WIB_TIMEZONE,
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});

export function parseTimestampToDate(value?: string | null): Date | null {
  if (!value) return null;
  const trimmed = String(value).trim();
  if (!trimmed) return null;
  let normalized = trimmed;
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d+)?$/.test(trimmed)) {
    normalized = `${trimmed.replace(' ', 'T')}Z`;
  }
  const d = new Date(normalized);
  if (Number.isNaN(d.getTime())) return null;
  return d;
}

function dateKeyToMiddayUtc(dateKey: string): Date | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateKey)) return null;
  const d = new Date(`${dateKey}T05:00:00Z`);
  return Number.isNaN(d.getTime()) ? null : d;
}

export function getWibDateKey(iso?: string | null): string {
  const d = parseTimestampToDate(iso);
  if (!d) return 'unknown';
  return wibDateKeyFormatter.format(d);
}

export function formatWibDateLong(dateKey: string): string {
  if (!dateKey || dateKey === 'unknown') return 'Tanggal Tidak Diketahui';
  const d = dateKeyToMiddayUtc(dateKey);
  if (!d) return dateKey;
  return wibDateLongFormatter.format(d);
}

export function formatWibDateCompact(dateKey: string): string {
  if (!dateKey || dateKey === 'unknown') return 'Tidak Diketahui';
  const d = dateKeyToMiddayUtc(dateKey);
  if (!d) return dateKey;
  return wibDateCompactFormatter.format(d);
}

export function formatWibDateShort(dateKey: string): string {
  if (!dateKey || dateKey === 'unknown') return '-';
  const d = dateKeyToMiddayUtc(dateKey);
  if (!d) return dateKey;
  return wibDateShortFormatter.format(d);
}

export function formatWibDateTime(iso?: string | null): string {
  const d = parseTimestampToDate(iso);
  if (!d) return '-';
  const datePart = wibDateShortFormatter.format(d);
  const timePart = wibTimeFormatter.format(d).replace('.', ':');
  return `${datePart}, ${timePart} WIB`;
}

export function buildDateRecapSummaries(results: AdminResultRow[]): DateRecapSummary[] {
  const byDate = new Map<string, AdminResultRow[]>();
  for (const row of results) {
    const key = getWibDateKey(row.completed_at);
    const list = byDate.get(key);
    if (list) {
      list.push(row);
    } else {
      byDate.set(key, [row]);
    }
  }

  const summaries: DateRecapSummary[] = [];
  for (const [dateKey, rows] of byDate.entries()) {
    const totalParticipants = rows.length;
    const examIds = new Set<number>();
    const subjectSet = new Set<string>();
    let sumScore = 0;
    let passedCount = 0;
    let flaggedCount = 0;
    let highestScore = -Infinity;
    let lowestScore = Infinity;

    for (const r of rows) {
      examIds.add(r.exam_id);
      if (r.subject_name) subjectSet.add(r.subject_name);
      const score = Number(r.final_score || 0);
      sumScore += score;
      if (r.passing_status === 'LULUS') passedCount += 1;
      if (r.session_status === 'flagged_cheating') flaggedCount += 1;
      if (score > highestScore) highestScore = score;
      if (score < lowestScore) lowestScore = score;
    }

    summaries.push({
      dateKey,
      dateLabel: formatWibDateLong(dateKey),
      dateShort: formatWibDateShort(dateKey),
      totalParticipants,
      examCount: examIds.size,
      subjects: Array.from(subjectSet).sort((a, b) => a.localeCompare(b, 'id')),
      passedCount,
      failedCount: totalParticipants - passedCount,
      passRate: totalParticipants > 0 ? (passedCount / totalParticipants) * 100 : 0,
      avgScore: totalParticipants > 0 ? sumScore / totalParticipants : 0,
      highestScore: totalParticipants > 0 ? highestScore : 0,
      lowestScore: totalParticipants > 0 ? lowestScore : 0,
      flaggedCount,
    });
  }

  return summaries.sort((a, b) => {
    if (a.dateKey === 'unknown') return 1;
    if (b.dateKey === 'unknown') return -1;
    return b.dateKey.localeCompare(a.dateKey);
  });
}

export function buildDateSubjectBreakdown(results: AdminResultRow[]): DateSubjectRecapRow[] {
  const groups = new Map<string, AdminResultRow[]>();
  for (const row of results) {
    const dateKey = getWibDateKey(row.completed_at);
    const key = `${dateKey}__${row.exam_id}`;
    const list = groups.get(key);
    if (list) {
      list.push(row);
    } else {
      groups.set(key, [row]);
    }
  }

  const breakdown: DateSubjectRecapRow[] = [];
  for (const rows of groups.values()) {
    const sample = rows[0];
    const dateKey = getWibDateKey(sample.completed_at);
    const totalParticipants = rows.length;
    let sumScore = 0;
    let passedCount = 0;
    let highestScore = -Infinity;
    let lowestScore = Infinity;

    for (const r of rows) {
      const score = Number(r.final_score || 0);
      sumScore += score;
      if (r.passing_status === 'LULUS') passedCount += 1;
      if (score > highestScore) highestScore = score;
      if (score < lowestScore) lowestScore = score;
    }

    breakdown.push({
      dateKey,
      dateLabel: formatWibDateLong(dateKey),
      examId: sample.exam_id,
      examTitle: sample.exam_title,
      subjectName: sample.subject_name,
      kkm: sample.kkm,
      totalParticipants,
      passedCount,
      failedCount: totalParticipants - passedCount,
      passRate: totalParticipants > 0 ? (passedCount / totalParticipants) * 100 : 0,
      avgScore: totalParticipants > 0 ? sumScore / totalParticipants : 0,
      highestScore: totalParticipants > 0 ? highestScore : 0,
      lowestScore: totalParticipants > 0 ? lowestScore : 0,
    });
  }

  return breakdown.sort((a, b) => {
    if (a.dateKey !== b.dateKey) {
      if (a.dateKey === 'unknown') return 1;
      if (b.dateKey === 'unknown') return -1;
      return b.dateKey.localeCompare(a.dateKey);
    }
    return a.subjectName.localeCompare(b.subjectName, 'id') || a.examId - b.examId;
  });
}

export function buildResultsWorkbook(results: AdminResultRow[]): XLSX.WorkBook {
  const sheetRows = results.map((row, index) => {
    const dateKey = getWibDateKey(row.completed_at);
    return {
      No: index + 1,
      'Tanggal (WIB)': dateKey === 'unknown' ? '-' : dateKey,
      'Nomor Peserta': row.exam_number,
      'Nama Lengkap': row.full_name,
      'Kelas / Rombel': row.class_name,
      'Paket Ujian': row.exam_title,
      'Mata Pelajaran': row.subject_name,
      Benar: row.total_correct,
      Salah: row.total_wrong,
      Kosong: row.total_empty,
      'Skor Akhir': Number(row.final_score.toFixed(2)),
      KKM: row.kkm,
      'Status Kelulusan': row.passing_status,
      'Pelanggaran Tab': row.violations_count,
      'Status Sesi':
        row.session_status === 'flagged_cheating'
          ? 'Dicurigai Curang (Pelanggaran Batas)'
          : 'Selesai Normal',
      'Waktu Selesai (WIB)': formatWibDateTime(row.completed_at),
    };
  });

  const worksheet = XLSX.utils.json_to_sheet(sheetRows);
  worksheet['!cols'] = [
    { wch: 5 },
    { wch: 13 },
    { wch: 16 },
    { wch: 28 },
    { wch: 14 },
    { wch: 30 },
    { wch: 22 },
    { wch: 8 },
    { wch: 8 },
    { wch: 8 },
    { wch: 12 },
    { wch: 8 },
    { wch: 16 },
    { wch: 15 },
    { wch: 32 },
    { wch: 24 },
  ];

  const dailySummaries = buildDateRecapSummaries(results);
  const dailySheetRows = dailySummaries.map((d, idx) => ({
    No: idx + 1,
    'Tanggal (WIB)': d.dateKey === 'unknown' ? '-' : d.dateKey,
    'Hari / Tanggal': d.dateLabel,
    'Jml Paket Ujian': d.examCount,
    'Mata Pelajaran': d.subjects.join(', '),
    'Jml Peserta': d.totalParticipants,
    'Tuntas KKM': d.passedCount,
    'Belum Tuntas': d.failedCount,
    '% Tuntas': Number(d.passRate.toFixed(1)),
    'Rata-Rata': Number(d.avgScore.toFixed(2)),
    'Nilai Tertinggi': Number(d.highestScore.toFixed(2)),
    'Nilai Terendah': Number(d.lowestScore.toFixed(2)),
    'Terindikasi Curang': d.flaggedCount,
  }));
  const dailySheet = XLSX.utils.json_to_sheet(dailySheetRows);
  dailySheet['!cols'] = [
    { wch: 5 },
    { wch: 13 },
    { wch: 28 },
    { wch: 15 },
    { wch: 44 },
    { wch: 12 },
    { wch: 12 },
    { wch: 13 },
    { wch: 10 },
    { wch: 11 },
    { wch: 15 },
    { wch: 14 },
    { wch: 18 },
  ];

  const dailySubjectRows = buildDateSubjectBreakdown(results).map((item, idx) => ({
    No: idx + 1,
    'Tanggal (WIB)': item.dateKey === 'unknown' ? '-' : item.dateKey,
    'Hari / Tanggal': item.dateLabel,
    'Mata Pelajaran': item.subjectName,
    'Paket Ujian': item.examTitle,
    KKM: item.kkm,
    'Jml Peserta': item.totalParticipants,
    'Tuntas KKM': item.passedCount,
    'Belum Tuntas': item.failedCount,
    '% Tuntas': Number(item.passRate.toFixed(1)),
    'Rata-Rata': Number(item.avgScore.toFixed(2)),
    Tertinggi: Number(item.highestScore.toFixed(2)),
    Terendah: Number(item.lowestScore.toFixed(2)),
  }));
  const dailySubjectSheet = XLSX.utils.json_to_sheet(dailySubjectRows);
  dailySubjectSheet['!cols'] = [
    { wch: 5 },
    { wch: 13 },
    { wch: 26 },
    { wch: 22 },
    { wch: 30 },
    { wch: 7 },
    { wch: 12 },
    { wch: 12 },
    { wch: 13 },
    { wch: 10 },
    { wch: 11 },
    { wch: 11 },
    { wch: 11 },
  ];

  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, worksheet, 'Rekap Nilai');
  XLSX.utils.book_append_sheet(workbook, dailySheet, 'Rekap Per Tanggal');
  XLSX.utils.book_append_sheet(workbook, dailySubjectSheet, 'Rincian Mapel Harian');
  return workbook;
}

export function exportResultsToExcel(results: AdminResultRow[], filename = 'Rekap_Nilai_CBT.xlsx') {
  const workbook = buildResultsWorkbook(results);
  XLSX.writeFile(workbook, filename);
}

export function downloadParticipantTemplateExcel() {
  const sampleRows = [
    {
      'Nomor Peserta': '2026-XII-013',
      'Nama Lengkap': 'Budi Santoso',
      'Jenis Kelamin': 'Laki-laki',
      'Ruang': 'Ruang 1',
      'Kelas / Rombel': 'XII IPA 1',
      'Status Aktif': 'AKTIF',
    },
    {
      'Nomor Peserta': '2026-XII-014',
      'Nama Lengkap': 'Citra Dewi Lestari',
      'Jenis Kelamin': 'Perempuan',
      'Ruang': 'Ruang 2',
      'Kelas / Rombel': 'XII IPA 2',
      'Status Aktif': 'AKTIF',
    },
  ];
  const worksheet = XLSX.utils.json_to_sheet(sampleRows);
  worksheet['!cols'] = [
    { wch: 18 },
    { wch: 30 },
    { wch: 15 },
    { wch: 14 },
    { wch: 18 },
    { wch: 14 },
  ];
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, worksheet, 'Template Peserta');
  XLSX.writeFile(workbook, 'Template_Import_Peserta_CBT.xlsx');
}

export function exportResultsToPdf(
  results: AdminResultRow[],
  institution: InstitutionSettings | null,
  examLabel = 'Semua Paket Ujian',
  dateLabel?: string
) {
  const doc = new jsPDF({ orientation: 'landscape', unit: 'mm', format: 'a4' });
  const schoolName = institution?.school_name || 'SATUAN PENDIDIKAN';
  const eventName = institution?.exam_event_name || 'Asesmen Berbasis Komputer';
  const academicYear = institution?.academic_year || '2026/2027';

  doc.setFont('helvetica', 'bold');
  doc.setFontSize(14);
  doc.text(schoolName.toUpperCase(), 148.5, 15, { align: 'center' });

  doc.setFont('helvetica', 'normal');
  doc.setFontSize(10);
  doc.text(`${eventName} · Tahun Pelajaran ${academicYear}`, 148.5, 21, { align: 'center' });

  doc.setDrawColor(30, 41, 59);
  doc.setLineWidth(0.6);
  doc.line(14, 25, 283, 25);

  const scopeSuffix = dateLabel ? `${examLabel} · ${dateLabel}` : examLabel;
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(10.5);
  doc.text(`LAPORAN REKAPITULASI NILAI PESERTA — ${scopeSuffix}`, 14, 32);
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(9);
  doc.text(`Dicetak pada: ${new Date().toLocaleString('id-ID')}`, 283, 32, { align: 'right' });

  autoTable(doc, {
    startY: 36,
    head: [
      [
        'No',
        'Tanggal',
        'No. Peserta',
        'Nama Lengkap',
        'Kelas',
        'Mata Pelajaran',
        'B',
        'S',
        'K',
        'Nilai',
        'Status',
        'Pelanggaran',
      ],
    ],
    body: results.map((r, idx) => [
      idx + 1,
      formatWibDateShort(getWibDateKey(r.completed_at)),
      r.exam_number,
      r.full_name,
      r.class_name,
      r.subject_name,
      r.total_correct,
      r.total_wrong,
      r.total_empty,
      r.final_score.toFixed(2),
      r.passing_status,
      r.session_status === 'flagged_cheating'
        ? `Curang (${r.violations_count}x)`
        : `${r.violations_count}x`,
    ]),
    styles: { fontSize: 8.2, cellPadding: 2.3 },
    headStyles: { fillColor: [15, 23, 42], textColor: 255, fontStyle: 'bold' },
    alternateRowStyles: { fillColor: [248, 250, 252] },
    columnStyles: {
      0: { halign: 'center', cellWidth: 9 },
      1: { halign: 'center', cellWidth: 22 },
      6: { halign: 'center', cellWidth: 9 },
      7: { halign: 'center', cellWidth: 9 },
      8: { halign: 'center', cellWidth: 9 },
      9: { halign: 'right', cellWidth: 15, fontStyle: 'bold' },
      10: { halign: 'center', cellWidth: 24 },
      11: { halign: 'center', cellWidth: 23 },
    },
  });

  const safeSlug = scopeSuffix.replace(/[^a-zA-Z0-9_-]+/g, '_');
  doc.save(`Rekap_Nilai_${safeSlug}.pdf`);
}

export function exportDailyRecapPdf(
  results: AdminResultRow[],
  institution: InstitutionSettings | null,
  scopeLabel = 'Semua Paket Ujian'
) {
  const doc = new jsPDF({ orientation: 'landscape', unit: 'mm', format: 'a4' });
  const schoolName = institution?.school_name || 'SATUAN PENDIDIKAN';
  const eventName = institution?.exam_event_name || 'Asesmen Berbasis Komputer';
  const academicYear = institution?.academic_year || '2026/2027';

  doc.setFont('helvetica', 'bold');
  doc.setFontSize(14);
  doc.text(schoolName.toUpperCase(), 148.5, 15, { align: 'center' });

  doc.setFont('helvetica', 'normal');
  doc.setFontSize(10);
  doc.text(`${eventName} · Tahun Pelajaran ${academicYear}`, 148.5, 21, { align: 'center' });

  doc.setDrawColor(30, 41, 59);
  doc.setLineWidth(0.6);
  doc.line(14, 25, 283, 25);

  doc.setFont('helvetica', 'bold');
  doc.setFontSize(11);
  doc.text(`REKAPITULASI NILAI HARIAN (PER TANGGAL WIB) — ${scopeLabel}`, 14, 32);
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(9);
  doc.text(`Dicetak pada: ${new Date().toLocaleString('id-ID')}`, 283, 32, { align: 'right' });

  const dailySummaries = buildDateRecapSummaries(results);
  const dailyBreakdown = buildDateSubjectBreakdown(results);

  autoTable(doc, {
    startY: 37,
    head: [
      [
        'No',
        'Hari / Tanggal (WIB)',
        'Jml Mapel',
        'Daftar Mata Pelajaran',
        'Peserta',
        'Tuntas',
        'Belum',
        '% Tuntas',
        'Rata-Rata',
        'Tertinggi',
        'Terendah',
      ],
    ],
    body: dailySummaries.map((d, idx) => [
      idx + 1,
      d.dateLabel,
      d.examCount,
      d.subjects.join(', '),
      d.totalParticipants,
      d.passedCount,
      d.failedCount,
      `${d.passRate.toFixed(1)}%`,
      d.avgScore.toFixed(2),
      d.highestScore.toFixed(2),
      d.lowestScore.toFixed(2),
    ]),
    styles: { fontSize: 8.2, cellPadding: 2.3 },
    headStyles: { fillColor: [15, 23, 42], textColor: 255, fontStyle: 'bold' },
    alternateRowStyles: { fillColor: [248, 250, 252] },
    columnStyles: {
      0: { halign: 'center', cellWidth: 9 },
      1: { cellWidth: 46, fontStyle: 'bold' },
      2: { halign: 'center', cellWidth: 18 },
      4: { halign: 'center', cellWidth: 16 },
      5: { halign: 'center', cellWidth: 16 },
      6: { halign: 'center', cellWidth: 15 },
      7: { halign: 'right', cellWidth: 18 },
      8: { halign: 'right', cellWidth: 19, fontStyle: 'bold' },
      9: { halign: 'right', cellWidth: 18 },
      10: { halign: 'right', cellWidth: 18 },
    },
  });

  const afterSummaryY = ((doc as any).lastAutoTable?.finalY || 90) + 8;
  const startBreakdownY = afterSummaryY > 175 ? (doc.addPage(), 16) : afterSummaryY;

  doc.setFont('helvetica', 'bold');
  doc.setFontSize(10.5);
  doc.text('RINCIAN NILAI PER MATA PELAJARAN & TANGGAL (WIB)', 14, startBreakdownY);

  autoTable(doc, {
    startY: startBreakdownY + 4,
    head: [
      [
        'No',
        'Tanggal (WIB)',
        'Mata Pelajaran',
        'Paket Ujian',
        'KKM',
        'Peserta',
        'Tuntas',
        '% Tuntas',
        'Rata-Rata',
        'Min',
        'Max',
      ],
    ],
    body: dailyBreakdown.map((item, idx) => [
      idx + 1,
      formatWibDateShort(item.dateKey),
      item.subjectName,
      item.examTitle,
      item.kkm,
      item.totalParticipants,
      item.passedCount,
      `${item.passRate.toFixed(1)}%`,
      item.avgScore.toFixed(2),
      item.lowestScore.toFixed(2),
      item.highestScore.toFixed(2),
    ]),
    styles: { fontSize: 8, cellPadding: 2.1 },
    headStyles: { fillColor: [30, 41, 59], textColor: 255, fontStyle: 'bold' },
    alternateRowStyles: { fillColor: [248, 250, 252] },
    columnStyles: {
      0: { halign: 'center', cellWidth: 9 },
      1: { halign: 'center', cellWidth: 24 },
      4: { halign: 'center', cellWidth: 13 },
      5: { halign: 'center', cellWidth: 16 },
      6: { halign: 'center', cellWidth: 16 },
      7: { halign: 'right', cellWidth: 18 },
      8: { halign: 'right', cellWidth: 19, fontStyle: 'bold' },
      9: { halign: 'right', cellWidth: 15 },
      10: { halign: 'right', cellWidth: 15 },
    },
  });

  const safeSlug = scopeLabel.replace(/[^a-zA-Z0-9_-]+/g, '_');
  doc.save(`Rekap_Nilai_Per_Tanggal_${safeSlug}.pdf`);
}

export async function exportParticipantCardsPdf(
  participants: Participant[],
  institution: InstitutionSettings | null
): Promise<void> {
  const doc = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'a4' });
  const schoolName = institution?.school_name || 'Sekolah Rakyat Terintegrasi 5 Ponorogo';
  const eventName = institution?.exam_event_name || 'Asesmen Sumatif Akhir Semester Ganjil';
  const logo = await loadLogoForPdf(institution?.logo_url);

  const cardWidth = 88;
  const cardHeight = 62;
  const marginX = 14;
  const marginY = 14;
  const gapX = 6;
  const gapY = 6;

  participants.forEach((p, idx) => {
    const indexOnPage = idx % 8;
    if (idx > 0 && indexOnPage === 0) {
      doc.addPage();
    }
    const col = indexOnPage % 2;
    const row = Math.floor(indexOnPage / 2);
    const x = marginX + col * (cardWidth + gapX);
    const y = marginY + row * (cardHeight + gapY);

    // Latar kartu putih bersih
    doc.setFillColor(255, 255, 255);
    doc.roundedRect(x, y, cardWidth, cardHeight, 2, 2, 'F');

    // Kop gelap pada bagian atas kartu (sudut atas membulat, bawah rata)
    doc.setFillColor(15, 23, 42);
    doc.roundedRect(x, y, cardWidth, 14, 2, 2, 'F');
    doc.rect(x, y + 10, cardWidth, 4, 'F');

    // Wadah putih untuk logo Sekolah Rakyat di kop kiri
    const boxX = x + 3;
    const boxY = y + 1.8;
    const boxSize = 10.4;
    doc.setFillColor(255, 255, 255);
    doc.roundedRect(boxX, boxY, boxSize, boxSize, 1.5, 1.5, 'F');

    if (logo) {
      const innerMax = 9.2;
      const ratio = logo.width / logo.height;
      const drawW = ratio >= 1 ? innerMax : innerMax * ratio;
      const drawH = ratio >= 1 ? innerMax / ratio : innerMax;
      const imgX = boxX + (boxSize - drawW) / 2;
      const imgY = boxY + (boxSize - drawH) / 2;
      doc.addImage(logo.dataUrl, 'PNG', imgX, imgY, drawW, drawH);
    }

    // Teks Kop Kartu
    const headerTextX = x + 15.5;
    const headerMaxW = cardWidth - 18.5;
    doc.setTextColor(255, 255, 255);
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(8.2);
    doc.text('KARTU PESERTA UJIAN CBT', headerTextX, y + 5.1);

    doc.setTextColor(226, 232, 240);
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(6.7);
    doc.text(fitTextSingleLine(doc, schoolName, headerMaxW), headerTextX, y + 9.0);

    doc.setTextColor(148, 163, 184);
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(6.1);
    doc.text(fitTextSingleLine(doc, eventName, headerMaxW), headerTextX, y + 12.2);

    // 6 Baris Identitas Peserta sesuai kolom manajemen peserta
    const labelX = x + 4;
    const colonX = x + 28.5;
    const valueX = x + 30.8;
    const valueMaxW = cardWidth - 34;

    const fields: Array<{
      label: string;
      value: string;
      bold?: boolean;
      size?: number;
      color?: [number, number, number];
    }> = [
      { label: 'No. Peserta', value: p.exam_number, bold: true, size: 8.8, color: [15, 23, 42] },
      { label: 'Nama Lengkap', value: p.full_name, bold: true, size: 7.9, color: [15, 23, 42] },
      { label: 'Jenis Kelamin', value: p.gender?.trim() || '-', bold: false, size: 7.7, color: [30, 41, 59] },
      { label: 'Ruang', value: p.room?.trim() || '-', bold: false, size: 7.7, color: [30, 41, 59] },
      { label: 'Kelas / Rombel', value: p.class_name, bold: false, size: 7.7, color: [30, 41, 59] },
      {
        label: 'Status',
        value: p.is_active ? 'Aktif' : 'Nonaktif',
        bold: true,
        size: 7.7,
        color: p.is_active ? [5, 150, 105] : [225, 29, 72],
      },
    ];

    fields.forEach((field, fIdx) => {
      const rowY = y + 19.6 + fIdx * 5.5;
      doc.setFont('helvetica', 'normal');
      doc.setFontSize(7.6);
      doc.setTextColor(71, 85, 105);
      doc.text(field.label, labelX, rowY);
      doc.text(':', colonX, rowY);

      doc.setFont('helvetica', field.bold ? 'bold' : 'normal');
      doc.setFontSize(field.size || 7.7);
      const [r, g, b] = field.color || [15, 23, 42];
      doc.setTextColor(r, g, b);
      doc.text(fitTextSingleLine(doc, field.value, valueMaxW), valueX, rowY);
    });

    // Garis pemisah & catatan bawah
    doc.setDrawColor(226, 232, 240);
    doc.setLineWidth(0.3);
    doc.line(x + 3.5, y + 52.5, x + cardWidth - 3.5, y + 52.5);

    doc.setFont('helvetica', 'normal');
    doc.setFontSize(6.7);
    doc.setTextColor(100, 116, 139);
    doc.text('Gunakan No. Peserta & Token Ujian saat login ruang CBT.', x + 4, y + 57.5);

    // Bingkai kartu
    doc.setDrawColor(148, 163, 184);
    doc.setLineWidth(0.4);
    doc.roundedRect(x, y, cardWidth, cardHeight, 2, 2, 'S');
  });

  doc.save('Kartu_Peserta_CBT.pdf');
}

export function exportStudentProofPdf(data: StudentResultResponse) {
  const doc = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'a5' });

  doc.setFont('helvetica', 'bold');
  doc.setFontSize(12);
  doc.text(data.institution.school_name.toUpperCase(), 74, 15, { align: 'center' });
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(9);
  doc.text(data.institution.exam_event_name, 74, 20, { align: 'center' });
  doc.line(12, 24, 136, 24);

  doc.setFont('helvetica', 'bold');
  doc.setFontSize(11);
  doc.text('BUKTI PENYELESAIAN UJIAN CBT', 74, 32, { align: 'center' });

  const rows: Array<[string, string]> = [
    ['Nomor Peserta', data.participant.exam_number],
    ['Nama Peserta', data.participant.full_name],
    ['Kelas / Rombel', data.participant.class_name],
    ['Paket Ujian', data.exam.title],
    ['Mata Pelajaran', data.exam.subject_name],
    ['Waktu Selesai', new Date(data.result.completed_at).toLocaleString('id-ID')],
    [
      'Status Sesi',
      data.session_status === 'flagged_cheating'
        ? `Dicurigai Curang (${data.violations_count}x Pelanggaran)`
        : 'Selesai Normal',
    ],
  ];

  if (data.show_result_to_student) {
    rows.push(
      ['Rincian Jawaban', `Benar: ${data.result.total_correct} · Salah: ${data.result.total_wrong} · Kosong: ${data.result.total_empty}`],
      ['Skor Akhir', `${data.result.final_score.toFixed(2)} (KKM ${data.exam.kkm})`],
      ['Status Kelulusan', data.result.passing_status]
    );
  }

  autoTable(doc, {
    startY: 38,
    body: rows,
    theme: 'grid',
    styles: { fontSize: 9, cellPadding: 3 },
    columnStyles: {
      0: { fontStyle: 'bold', cellWidth: 42, fillColor: [248, 250, 252] },
    },
  });

  doc.setFontSize(8);
  doc.setTextColor(100, 116, 139);
  doc.text('Dokumen ini diterbitkan secara otomatis oleh Sistem CBT Sekolah/Madrasah.', 74, 192, {
    align: 'center',
  });

  doc.save(`Bukti_Ujian_${data.participant.exam_number}.pdf`);
}

function buildAnswerRecapSheets(recap: AnswerRecapResponse): {
  wsMatrix: XLSX.WorkSheet;
  wsScore: XLSX.WorkSheet;
  wsItem: XLSX.WorkSheet;
} {
  const { exam, questions, rows } = recap;
  const qHeaders = questions.map((q) => `S${q.question_number}`);

  const matrixAoa: Array<Array<string | number>> = [
    [`REKAPITULASI JAWABAN PER SOAL — ${exam.subject_name} (${exam.title})`],
    ['', '', '', 'Kunci Jawaban', ...questions.map((q) => q.correct_answer), '', '', '', '', ''],
    ['', '', '', 'Persentase Benar', ...questions.map((q) => `${q.correct_rate}%`), '', '', '', '', ''],
    ['No', 'No. Peserta', 'Nama Lengkap', 'Kelas', ...qHeaders, 'Benar', 'Salah', 'Kosong', 'Skor Akhir', 'Status'],
    ...rows.map((row, rIdx) => [
      rIdx + 1,
      row.exam_number,
      row.full_name,
      row.class_name,
      ...questions.map((q, qIdx) => {
        const ans = row.answers[qIdx];
        if (!ans) return '- (K)';
        return ans === q.correct_answer ? `${ans} (B)` : `${ans} (S)`;
      }),
      row.total_correct,
      row.total_wrong,
      row.total_empty,
      Number(row.final_score.toFixed(2)),
      row.passing_status,
    ]),
  ];

  const wsMatrix = XLSX.utils.aoa_to_sheet(matrixAoa);
  wsMatrix['!cols'] = [
    { wch: 5 },
    { wch: 16 },
    { wch: 28 },
    { wch: 16 },
    ...questions.map(() => ({ wch: 7 })),
    { wch: 8 },
    { wch: 8 },
    { wch: 8 },
    { wch: 11 },
    { wch: 14 },
  ];

  const scoreAoa: Array<Array<string | number>> = [
    [`SKOR BUTIR SOAL (1 = BENAR, 0 = SALAH/KOSONG) — ${exam.subject_name} (${exam.title})`],
    ['', '', '', 'Kunci Jawaban', ...questions.map((q) => q.correct_answer), '', ''],
    ['', '', '', 'Jml Siswa Benar', ...questions.map((q) => q.correct_count), '', ''],
    ['No', 'No. Peserta', 'Nama Lengkap', 'Kelas', ...qHeaders, 'Total Benar', 'Skor Akhir'],
    ...rows.map((row, rIdx) => [
      rIdx + 1,
      row.exam_number,
      row.full_name,
      row.class_name,
      ...questions.map((q, qIdx) => (row.answers[qIdx] === q.correct_answer ? 1 : 0)),
      row.total_correct,
      Number(row.final_score.toFixed(2)),
    ]),
  ];

  const wsScore = XLSX.utils.aoa_to_sheet(scoreAoa);
  wsScore['!cols'] = [
    { wch: 5 },
    { wch: 16 },
    { wch: 28 },
    { wch: 16 },
    ...questions.map(() => ({ wch: 5 })),
    { wch: 12 },
    { wch: 12 },
  ];

  const itemAnalysisRows = questions.map((q) => {
    const cleanText = q.question_text.replace(/\s+/g, ' ').trim();
    const snippet = cleanText.length > 100 ? `${cleanText.slice(0, 100)}…` : cleanText;
    const difficulty =
      q.correct_rate >= 70 ? 'Mudah' : q.correct_rate >= 30 ? 'Sedang' : 'Sukar';
    return {
      'No. Soal': q.question_number,
      'Kunci Jawaban': q.correct_answer,
      'Ringkasan Pertanyaan': snippet,
      Bobot: q.score_weight,
      'Jml Benar': q.correct_count,
      'Jml Salah': q.wrong_count,
      'Jml Kosong': q.empty_count,
      'Persentase Benar (%)': q.correct_rate,
      'Kategori Kesukaran': difficulty,
    };
  });

  const wsItem = XLSX.utils.json_to_sheet(itemAnalysisRows);
  wsItem['!cols'] = [
    { wch: 10 },
    { wch: 14 },
    { wch: 54 },
    { wch: 8 },
    { wch: 11 },
    { wch: 11 },
    { wch: 11 },
    { wch: 20 },
    { wch: 18 },
  ];

  return { wsMatrix, wsScore, wsItem };
}

function makeUniqueSheetName(raw: string, usedNames: Set<string>): string {
  const cleaned = raw.replace(/[\\/*?:[\]]/g, '_').trim() || 'Sheet';
  let candidate = cleaned.slice(0, 31);
  let counter = 2;
  while (usedNames.has(candidate)) {
    const suffix = `_${counter}`;
    candidate = `${cleaned.slice(0, 31 - suffix.length)}${suffix}`;
    counter += 1;
  }
  usedNames.add(candidate);
  return candidate;
}

export function buildCombinedResultsAndRecapWorkbook(
  results: AdminResultRow[],
  recaps: AnswerRecapResponse[]
): XLSX.WorkBook {
  const workbook = buildResultsWorkbook(results);
  const usedNames = new Set<string>(workbook.SheetNames);

  if (recaps.length === 1) {
    const { wsMatrix, wsScore, wsItem } = buildAnswerRecapSheets(recaps[0]);
    XLSX.utils.book_append_sheet(
      workbook,
      wsMatrix,
      makeUniqueSheetName('Jawaban & Status', usedNames)
    );
    XLSX.utils.book_append_sheet(
      workbook,
      wsScore,
      makeUniqueSheetName('Skor Butir (1-0)', usedNames)
    );
    XLSX.utils.book_append_sheet(
      workbook,
      wsItem,
      makeUniqueSheetName('Analisis Butir', usedNames)
    );
  } else {
    for (const recap of recaps) {
      const { wsMatrix, wsScore, wsItem } = buildAnswerRecapSheets(recap);
      const tag = recap.exam.subject_name.replace(/[^a-zA-Z0-9_-]+/g, '_');
      XLSX.utils.book_append_sheet(
        workbook,
        wsMatrix,
        makeUniqueSheetName(`Jwb_${recap.exam.id}_${tag}`, usedNames)
      );
      XLSX.utils.book_append_sheet(
        workbook,
        wsScore,
        makeUniqueSheetName(`Skor_${recap.exam.id}_${tag}`, usedNames)
      );
      XLSX.utils.book_append_sheet(
        workbook,
        wsItem,
        makeUniqueSheetName(`Anls_${recap.exam.id}_${tag}`, usedNames)
      );
    }
  }

  return workbook;
}

export function exportAnswerRecapToExcel(
  recap: AnswerRecapResponse,
  classLabel = 'Semua_Kelas',
  dateLabel?: string
) {
  const { wsMatrix, wsScore, wsItem } = buildAnswerRecapSheets(recap);
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, wsMatrix, 'Jawaban & Status');
  XLSX.utils.book_append_sheet(workbook, wsScore, 'Skor Butir (1-0)');
  XLSX.utils.book_append_sheet(workbook, wsItem, 'Analisis Butir');

  const safeSubject = recap.exam.subject_name.replace(/[^a-zA-Z0-9_-]+/g, '_');
  const safeClass = classLabel.replace(/[^a-zA-Z0-9_-]+/g, '_');
  const safeDate = dateLabel ? `_${dateLabel.replace(/[^a-zA-Z0-9_-]+/g, '_')}` : '';
  XLSX.writeFile(workbook, `Rekap_Jawaban_${safeSubject}_${safeClass}${safeDate}.xlsx`);
}


