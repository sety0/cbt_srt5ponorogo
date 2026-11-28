import type { User } from 'firebase/auth';
import {
  AlertCircle,
  CheckCircle2,
  CloudUpload,
  Download,
  Edit3,
  FileSpreadsheet,
  FileText,
  FileUp,
  Folder,
  FolderPlus,
  HardDrive,
  Loader2,
  LogOut,
  RefreshCw,
  Search,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { GoogleSignInButton } from '../../components/admin/GoogleSignInButton';
import { apiFetch } from '../../lib/api';
import {
  CBT_DRIVE_BACKUP_FOLDER,
  fetchResultsAndRecaps,
  uploadResultsAndAnswersToDrive,
} from '../../lib/drive-recap-sync';
import {
  createDriveFolder,
  DOCX_MIME,
  downloadDriveFileBlob,
  DRIVE_FOLDER_MIME,
  DriveAuthExpiredError,
  findOrCreateDriveFolder,
  getGoogleDriveAccessToken,
  GOOGLE_DOC_MIME,
  googleDriveLogout,
  googleDriveSignIn,
  initGoogleDriveAuth,
  listDriveFiles,
  renameDriveFile,
  trashDriveFile,
  uploadFileToDrive,
  type DriveFileItem,
  type DriveFilterMode,
} from '../../lib/google-drive';
import { compressImageDataUrl } from '../../lib/image-compress';
import {
  parseWordQuestionsFile,
  type ParsedWordQuestion,
} from '../../lib/word-question-parser';
import type { AdminQuestion, Exam } from '../../types/cbt';

const BACKUP_FOLDER_NAME = CBT_DRIVE_BACKUP_FOLDER;

type ConfirmModalState =
  | {
      kind: 'trash';
      file: DriveFileItem;
    }
  | {
      kind: 'rename';
      file: DriveFileItem;
      nextName: string;
    }
  | {
      kind: 'create_folder';
      folderName: string;
    }
  | {
      kind: 'upload_local';
      file: File;
    }
  | {
      kind: 'backup_bank';
      examId: string;
    }
  | {
      kind: 'backup_results';
      examId: string;
    }
  | {
      kind: 'enable_auto_recap';
      examId: string;
    };

function formatBytes(rawSize?: string): string {
  const bytes = Number(rawSize);
  if (!Number.isFinite(bytes) || bytes <= 0) return '-';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function isWordOrGoogleDoc(file: DriveFileItem): boolean {
  return (
    file.mimeType === DOCX_MIME ||
    file.mimeType === GOOGLE_DOC_MIME ||
    file.name.toLowerCase().endsWith('.docx')
  );
}

export const AdminGoogleDrivePage: React.FC = () => {
  const [needsAuth, setNeedsAuth] = useState(true);
  const [googleUser, setGoogleUser] = useState<User | null>(null);
  const [accessToken, setAccessToken] = useState<string | null>(() =>
    getGoogleDriveAccessToken()
  );
  const [isLoggingIn, setIsLoggingIn] = useState(false);

  const [files, setFiles] = useState<DriveFileItem[]>([]);
  const [nextPageToken, setNextPageToken] = useState<string | undefined>(undefined);
  const [loadingFiles, setLoadingFiles] = useState(false);
  const [filterMode, setFilterMode] = useState<DriveFilterMode>('all');
  const [searchInput, setSearchInput] = useState('');
  const [activeSearch, setActiveSearch] = useState('');
  const [breadcrumbs, setBreadcrumbs] = useState<Array<{ id: string; name: string }>>([
    { id: 'root', name: 'Drive Saya' },
  ]);

  const [exams, setExams] = useState<Exam[]>([]);
  const [selectedBackupExamId, setSelectedBackupExamId] = useState<string>('ALL');
  const [selectedResultExamId, setSelectedResultExamId] = useState<string>('ALL');

  const [feedback, setFeedback] = useState<{
    type: 'success' | 'error';
    text: string;
  } | null>(null);
  const [busyAction, setBusyAction] = useState(false);

  const [confirmModal, setConfirmModal] = useState<ConfirmModalState | null>(null);
  const uploadInputRef = useRef<HTMLInputElement | null>(null);

  const [autoRecapEnabled, setAutoRecapEnabled] = useState(false);
  const [autoRecapSyncing, setAutoRecapSyncing] = useState(false);
  const [autoRecapStatus, setAutoRecapStatus] = useState<string | null>(null);
  const autoRecapFingerprintRef = useRef<string | null>(null);

  // Import Word from Drive modal state
  const [importModal, setImportModal] = useState<{
    file: DriveFileItem;
    parsing: boolean;
    questions: ParsedWordQuestion[];
    formatLabel: string;
    targetExamId: number;
    replaceExisting: boolean;
    importing: boolean;
    progress: string | null;
    error: string | null;
  } | null>(null);

  const currentFolder = breadcrumbs[breadcrumbs.length - 1] || { id: 'root', name: 'Drive Saya' };

  useEffect(() => {
    const unsub = initGoogleDriveAuth(
      (user, token) => {
        setGoogleUser(user);
        setAccessToken(token);
        setNeedsAuth(false);
      },
      (user) => {
        setGoogleUser(user);
        setAccessToken(null);
        setNeedsAuth(true);
      }
    );
    return () => unsub();
  }, []);

  useEffect(() => {
    apiFetch<{ exams: Exam[] }>('/api/admin/exams', { admin: true })
      .then((res) => setExams(res.exams))
      .catch(() => {});
  }, []);

  const loadDriveFiles = useCallback(
    async (opts?: {
      tokenOverride?: string;
      folderId?: string;
      search?: string;
      mode?: DriveFilterMode;
      pageToken?: string;
      append?: boolean;
    }) => {
      const token = opts?.tokenOverride ?? accessToken ?? getGoogleDriveAccessToken();
      if (!token) {
        setNeedsAuth(true);
        return;
      }
      setLoadingFiles(true);
      try {
        const res = await listDriveFiles({
          accessToken: token,
          folderId: opts?.folderId ?? currentFolder.id,
          search: opts?.search ?? activeSearch,
          filterMode: opts?.mode ?? filterMode,
          pageToken: opts?.pageToken,
        });
        setFiles((prev) => (opts?.append ? [...prev, ...res.files] : res.files));
        setNextPageToken(res.nextPageToken);
      } catch (err: any) {
        if (err instanceof DriveAuthExpiredError) {
          setAccessToken(null);
          setNeedsAuth(true);
        }
        setFeedback({
          type: 'error',
          text: err?.message || 'Gagal memuat daftar file dari Google Drive.',
        });
      } finally {
        setLoadingFiles(false);
      }
    },
    [accessToken, activeSearch, currentFolder.id, filterMode]
  );

  useEffect(() => {
    if (accessToken && !needsAuth) {
      void loadDriveFiles();
    }
  }, [accessToken, needsAuth, currentFolder.id, filterMode, activeSearch, loadDriveFiles]);

  const handleGoogleSignIn = async () => {
    setIsLoggingIn(true);
    setFeedback(null);
    try {
      const result = await googleDriveSignIn();
      setGoogleUser(result.user);
      setAccessToken(result.accessToken);
      setNeedsAuth(false);
      setFeedback({
        type: 'success',
        text: `Berhasil terhubung ke Google Drive (${result.user.email || result.user.displayName || 'Akun Google'}).`,
      });
    } catch (err: any) {
      setFeedback({
        type: 'error',
        text: err?.message || 'Gagal menghubungkan akun Google Drive.',
      });
    } finally {
      setIsLoggingIn(false);
    }
  };

  const handleGoogleLogout = async () => {
    setAutoRecapEnabled(false);
    setAutoRecapStatus(null);
    autoRecapFingerprintRef.current = null;
    await googleDriveLogout();
    setAccessToken(null);
    setGoogleUser(null);
    setNeedsAuth(true);
    setFiles([]);
    setBreadcrumbs([{ id: 'root', name: 'Drive Saya' }]);
  };

  const runAutoRecapSyncCheck = useCallback(
    async (force = false) => {
      const token = accessToken ?? getGoogleDriveAccessToken();
      if (!token) {
        setAutoRecapEnabled(false);
        setNeedsAuth(true);
        return;
      }

      setAutoRecapSyncing(true);
      try {
        const examObj =
          selectedResultExamId === 'ALL'
            ? null
            : exams.find((e) => String(e.id) === selectedResultExamId);
        const examLabel = examObj ? examObj.subject_name : 'Semua_Ujian';

        const check = await fetchResultsAndRecaps({ examId: selectedResultExamId });
        if (check.results.length === 0) {
          setAutoRecapStatus(
            `Aktif memantau · Belum ada peserta yang selesai ujian (${new Date().toLocaleTimeString('id-ID')})`
          );
          return;
        }

        if (!force && autoRecapFingerprintRef.current === check.fingerprint) {
          setAutoRecapStatus(
            `Auto-Upload aktif · ${check.results.length} hasil ujian sudah mutakhir (dicek ${new Date().toLocaleTimeString('id-ID')})`
          );
          return;
        }

        const uploaded = await uploadResultsAndAnswersToDrive({
          accessToken: token,
          examId: selectedResultExamId,
          examLabel,
          mode: 'auto',
        });
        autoRecapFingerprintRef.current = uploaded.fingerprint;
        setAutoRecapStatus(
          `Tersinkron otomatis pukul ${new Date().toLocaleTimeString('id-ID')}: "${uploaded.file.name}" (${uploaded.resultCount} peserta, ${uploaded.examCount} paket)`
        );
        void loadDriveFiles();
      } catch (err: any) {
        if (err instanceof DriveAuthExpiredError) {
          setAutoRecapEnabled(false);
          setAccessToken(null);
          setNeedsAuth(true);
        }
        setAutoRecapStatus(`Auto-Upload tertunda: ${err?.message || 'Gagal mengunggah.'}`);
      } finally {
        setAutoRecapSyncing(false);
      }
    },
    [accessToken, exams, loadDriveFiles, selectedResultExamId]
  );

  useEffect(() => {
    if (!autoRecapEnabled || !accessToken || needsAuth) return;
    const timer = setInterval(() => {
      void runAutoRecapSyncCheck(false);
    }, 30_000);
    return () => clearInterval(timer);
  }, [autoRecapEnabled, accessToken, needsAuth, runAutoRecapSyncCheck]);

  const handleSearchSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    setActiveSearch(searchInput.trim());
  };

  const handleOpenFolder = (folder: DriveFileItem) => {
    setActiveSearch('');
    setSearchInput('');
    setBreadcrumbs((prev) => [...prev, { id: folder.id, name: folder.name }]);
  };

  const handleBreadcrumbClick = (index: number) => {
    setActiveSearch('');
    setSearchInput('');
    setBreadcrumbs((prev) => prev.slice(0, index + 1));
  };

  const handleDownloadFile = async (file: DriveFileItem) => {
    const token = accessToken ?? getGoogleDriveAccessToken();
    if (!token) {
      setNeedsAuth(true);
      return;
    }
    setFeedback(null);
    try {
      const { blob, fileName } = await downloadDriveFileBlob(token, file);
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = fileName;
      a.click();
      URL.revokeObjectURL(url);
    } catch (err: any) {
      if (err instanceof DriveAuthExpiredError) {
        setAccessToken(null);
        setNeedsAuth(true);
      }
      setFeedback({
        type: 'error',
        text: err?.message || 'Gagal mengunduh file dari Google Drive.',
      });
    }
  };

  const handleOpenImportWordModal = async (file: DriveFileItem) => {
    const token = accessToken ?? getGoogleDriveAccessToken();
    if (!token) {
      setNeedsAuth(true);
      return;
    }
    const defaultExamId = exams[0]?.id || 0;
    setImportModal({
      file,
      parsing: true,
      questions: [],
      formatLabel: '',
      targetExamId: defaultExamId,
      replaceExisting: false,
      importing: false,
      progress: 'Mengunduh & membaca dokumen Word dari Google Drive...',
      error: null,
    });

    try {
      const { blob, fileName } = await downloadDriveFileBlob(token, file);
      const docFile = new File([blob], fileName, { type: DOCX_MIME });
      const parsed = await parseWordQuestionsFile(docFile);
      if (parsed.questions.length === 0) {
        setImportModal((prev) =>
          prev
            ? {
                ...prev,
                parsing: false,
                progress: null,
                error:
                  'Tidak ditemukan butir soal yang valid di dokumen ini. Pastikan menggunakan format template Word CBT.',
              }
            : null
        );
        return;
      }
      const formatLabel =
        parsed.format_detected === 'table'
          ? 'Format Tabel Word'
          : parsed.format_detected === 'mixed'
          ? 'Kombinasi Tabel & Teks'
          : 'Format Teks Word';
      setImportModal((prev) =>
        prev
          ? {
              ...prev,
              parsing: false,
              progress: null,
              questions: parsed.questions,
              formatLabel,
            }
          : null
      );
    } catch (err: any) {
      if (err instanceof DriveAuthExpiredError) {
        setAccessToken(null);
        setNeedsAuth(true);
      }
      setImportModal((prev) =>
        prev
          ? {
              ...prev,
              parsing: false,
              progress: null,
              error: err?.message || 'Gagal membaca dokumen dari Google Drive.',
            }
          : null
      );
    }
  };

  const handleConfirmImportFromDrive = async () => {
    if (!importModal || importModal.questions.length === 0 || !importModal.targetExamId) return;
    setImportModal((prev) =>
      prev ? { ...prev, importing: true, error: null, progress: 'Menyiapkan data soal...' } : null
    );

    try {
      let startOffset = 0;
      if (!importModal.replaceExisting) {
        const existingRes = await apiFetch<{ questions: AdminQuestion[] }>(
          `/api/admin/questions?exam_id=${importModal.targetExamId}`,
          { admin: true }
        );
        startOffset = existingRes.questions.length;
      }

      const prepared = [];
      for (let i = 0; i < importModal.questions.length; i++) {
        const q = importModal.questions[i];
        const uploadImg = async (raw: string | null, prefix: string) => {
          if (!raw) return null;
          const compressed = await compressImageDataUrl(raw);
          const up = await apiFetch<{ url: string }>('/api/admin/upload-image', {
            method: 'POST',
            admin: true,
            body: JSON.stringify({ data_url: compressed.dataUrl, prefix }),
          });
          return up.url;
        };

        if (
          q.image_data_url ||
          q.option_a_image_data_url ||
          q.option_b_image_data_url ||
          q.option_c_image_data_url ||
          q.option_d_image_data_url ||
          q.option_e_image_data_url
        ) {
          setImportModal((prev) =>
            prev
              ? { ...prev, progress: `Mengunggah gambar soal ke-${i + 1} dari ${importModal.questions.length}...` }
              : null
          );
        }

        const qNum = startOffset + i + 1;
        prepared.push({
          question_number: qNum,
          question_text: q.question_text.trim() || 'Perhatikan gambar berikut!',
          image_url: await uploadImg(q.image_data_url, `drive_q${qNum}`),
          option_a: q.option_a.trim() || '-',
          option_b: q.option_b.trim() || '-',
          option_c: q.option_c.trim() || '-',
          option_d: q.option_d.trim() || '-',
          option_e: q.option_e.trim() || '-',
          option_a_image: await uploadImg(q.option_a_image_data_url, `drive_q${qNum}_a`),
          option_b_image: await uploadImg(q.option_b_image_data_url, `drive_q${qNum}_b`),
          option_c_image: await uploadImg(q.option_c_image_data_url, `drive_q${qNum}_c`),
          option_d_image: await uploadImg(q.option_d_image_data_url, `drive_q${qNum}_d`),
          option_e_image: await uploadImg(q.option_e_image_data_url, `drive_q${qNum}_e`),
          correct_answer: q.correct_answer,
          score_weight: q.score_weight > 0 ? q.score_weight : 1,
        });
      }

      setImportModal((prev) =>
        prev ? { ...prev, progress: `Menyimpan ${prepared.length} soal & sinkronisasi ke Supabase...` } : null
      );
      const res = await apiFetch<{
        inserted: number;
        cloud_synced?: boolean;
        cloud_message?: string;
      }>('/api/admin/questions/bulk', {
        method: 'POST',
        admin: true,
        body: JSON.stringify({
          exam_id: importModal.targetExamId,
          replace_existing: importModal.replaceExisting,
          questions: prepared,
        }),
      });

      const targetExam = exams.find((e) => e.id === importModal.targetExamId);
      setImportModal(null);
      setFeedback({
        type: 'success',
        text: `Berhasil mengimpor ${res.inserted} butir soal dari Google Drive ("${importModal.file.name}") ke paket "${targetExam?.subject_name || 'Paket Ujian'}"${res.cloud_synced ? ' dan tersinkron ke Supabase' : ''}.`,
      });
    } catch (err: any) {
      setImportModal((prev) =>
        prev
          ? {
              ...prev,
              importing: false,
              progress: null,
              error: err?.message || 'Gagal mengimpor soal dari Google Drive.',
            }
          : null
      );
    }
  };

  const executeConfirmedDriveMutation = async () => {
    if (!confirmModal) return;
    const token = accessToken ?? getGoogleDriveAccessToken();
    if (!token) {
      setConfirmModal(null);
      setNeedsAuth(true);
      return;
    }

    setBusyAction(true);
    setFeedback(null);
    try {
      if (confirmModal.kind === 'trash') {
        await trashDriveFile(token, confirmModal.file.id);
        setFeedback({
          type: 'success',
          text: `"${confirmModal.file.name}" berhasil dipindahkan ke Sampah Google Drive.`,
        });
      } else if (confirmModal.kind === 'rename') {
        if (!confirmModal.nextName.trim()) {
          throw new Error('Nama file baru tidak boleh kosong.');
        }
        const updated = await renameDriveFile(
          token,
          confirmModal.file.id,
          confirmModal.nextName.trim()
        );
        setFeedback({
          type: 'success',
          text: `Berhasil mengubah nama menjadi "${updated.name}".`,
        });
      } else if (confirmModal.kind === 'create_folder') {
        if (!confirmModal.folderName.trim()) {
          throw new Error('Nama folder tidak boleh kosong.');
        }
        const created = await createDriveFolder({
          accessToken: token,
          name: confirmModal.folderName.trim(),
          parentId: currentFolder.id,
        });
        setFeedback({
          type: 'success',
          text: `Folder "${created.name}" berhasil dibuat di Google Drive.`,
        });
      } else if (confirmModal.kind === 'upload_local') {
        const uploaded = await uploadFileToDrive({
          accessToken: token,
          name: confirmModal.file.name,
          mimeType: confirmModal.file.type || 'application/octet-stream',
          content: confirmModal.file,
          folderId: currentFolder.id,
        });
        setFeedback({
          type: 'success',
          text: `File "${uploaded.name}" berhasil diunggah ke Google Drive.`,
        });
      } else if (confirmModal.kind === 'backup_bank') {
        const targetExams =
          confirmModal.examId === 'ALL'
            ? exams
            : exams.filter((e) => String(e.id) === confirmModal.examId);
        if (targetExams.length === 0) {
          throw new Error('Tidak ada paket ujian yang dipilih untuk di-backup.');
        }

        const packages = await Promise.all(
          targetExams.map(async (ex) => {
            const qRes = await apiFetch<{ questions: AdminQuestion[] }>(
              `/api/admin/questions?exam_id=${ex.id}`,
              { admin: true }
            );
            return {
              exam: ex,
              questions: qRes.questions,
            };
          })
        );

        const totalQ = packages.reduce((acc, p) => acc + p.questions.length, 0);
        const backupPayload = {
          exported_at: new Date().toISOString(),
          total_exams: packages.length,
          total_questions: totalQ,
          packages,
        };
        const folder = await findOrCreateDriveFolder(token, BACKUP_FOLDER_NAME);
        const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');
        const label =
          confirmModal.examId === 'ALL'
            ? `Backup_CBT_Lengkap_${stamp}.json`
            : `Backup_CBT_${(targetExams[0]?.subject_name || 'Paket').replace(/[^a-z0-9_-]+/gi, '_')}_${stamp}.json`;

        const uploaded = await uploadFileToDrive({
          accessToken: token,
          name: label,
          mimeType: 'application/json',
          content: JSON.stringify(backupPayload, null, 2),
          folderId: folder.id,
        });

        setFeedback({
          type: 'success',
          text: `Backup "${uploaded.name}" (${packages.length} paket, ${totalQ} soal) berhasil disimpan ke folder "${BACKUP_FOLDER_NAME}" di Google Drive.`,
        });
      } else if (confirmModal.kind === 'backup_results') {
        const examObj =
          confirmModal.examId === 'ALL'
            ? null
            : exams.find((e) => String(e.id) === confirmModal.examId);
        const uploaded = await uploadResultsAndAnswersToDrive({
          accessToken: token,
          examId: confirmModal.examId,
          examLabel: examObj ? examObj.subject_name : 'Semua_Ujian',
          mode: 'manual',
        });

        setFeedback({
          type: 'success',
          text: `Rekap Nilai & Jawaban Per Soal "${uploaded.file.name}" (${uploaded.resultCount} peserta, ${uploaded.examCount} paket ujian) berhasil diunggah ke folder "${BACKUP_FOLDER_NAME}" di Google Drive.`,
        });
      } else if (confirmModal.kind === 'enable_auto_recap') {
        autoRecapFingerprintRef.current = null;
        setAutoRecapEnabled(true);
        setConfirmModal(null);
        await runAutoRecapSyncCheck(true);
        setFeedback({
          type: 'success',
          text: `Auto-Upload Rekap Nilai & Jawaban ke Google Drive diaktifkan untuk sesi proktor ini.`,
        });
        return;
      }

      setConfirmModal(null);
      await loadDriveFiles();
    } catch (err: any) {
      if (err instanceof DriveAuthExpiredError) {
        setAccessToken(null);
        setNeedsAuth(true);
        setConfirmModal(null);
      }
      setFeedback({
        type: 'error',
        text: err?.message || 'Operasi Google Drive gagal dijalankan.',
      });
    } finally {
      setBusyAction(false);
    }
  };

  return (
    <div className="max-w-6xl space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h1 className="text-xl font-bold text-slate-900 dark:text-white flex items-center gap-2">
            <HardDrive className="h-5 w-5 text-blue-600 dark:text-blue-400" />
            Integrasi Google Drive
          </h1>
          <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
            Impor soal Word (.docx) langsung dari Google Drive serta cadangkan bank soal dan rekap
            nilai ujian ke folder Drive Anda dengan izin pengguna.
          </p>
        </div>

        {!needsAuth && accessToken && (
          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => void loadDriveFiles()}
              disabled={loadingFiles}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-2 text-xs font-semibold hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-50"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loadingFiles ? 'animate-spin' : ''}`} />
              Muat Ulang
            </button>
            <button
              type="button"
              onClick={() => void handleGoogleLogout()}
              className="inline-flex items-center gap-1.5 rounded-lg border border-rose-200 dark:border-rose-900 px-3 py-2 text-xs font-semibold text-rose-600 dark:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/40"
            >
              <LogOut className="h-3.5 w-3.5" />
              Putuskan Google Drive
            </button>
          </div>
        )}
      </div>

      {feedback && (
        <div
          className={`flex items-start justify-between gap-3 rounded-xl border px-4 py-3 text-xs font-medium ${
            feedback.type === 'success'
              ? 'border-emerald-300 bg-emerald-50 text-emerald-800 dark:border-emerald-800 dark:bg-emerald-950/50 dark:text-emerald-200'
              : 'border-rose-300 bg-rose-50 text-rose-700 dark:border-rose-800 dark:bg-rose-950/50 dark:text-rose-200'
          }`}
        >
          <span className="flex items-start gap-2">
            {feedback.type === 'success' ? (
              <CheckCircle2 className="h-4 w-4 shrink-0 mt-0.5" />
            ) : (
              <AlertCircle className="h-4 w-4 shrink-0 mt-0.5" />
            )}
            <span>{feedback.text}</span>
          </span>
          <button
            type="button"
            onClick={() => setFeedback(null)}
            className="rounded p-0.5 hover:bg-black/5 dark:hover:bg-white/10"
            aria-label="Tutup pemberitahuan"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {/* Auth Gate Card */}
      {needsAuth || !accessToken ? (
        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-8 text-center space-y-4">
          <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-xl bg-blue-50 dark:bg-blue-950/50 text-blue-600 dark:text-blue-400">
            <HardDrive className="h-6 w-6" />
          </div>
          <div className="max-w-lg mx-auto space-y-1.5">
            <h2 className="text-base font-bold text-slate-900 dark:text-white">
              Hubungkan Akun Google Drive
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400 leading-relaxed">
              Masuk dengan akun Google Anda untuk menelusuri file Word soal ujian, mengunduh atau
              mengelola file, serta mencadangkan arsip bank soal dan rekap nilai ke Google Drive
              atas izin Anda. Token akses hanya disimpan sementara di memori sesi browser.
            </p>
          </div>
          <div className="pt-2 flex justify-center">
            <GoogleSignInButton onClick={handleGoogleSignIn} loading={isLoggingIn} />
          </div>
        </div>
      ) : (
        <>
          {/* Connected Account Strip */}
          {googleUser && (
            <div className="flex flex-wrap items-center justify-between gap-4 rounded-xl border border-emerald-200 dark:border-emerald-900/70 bg-emerald-50/50 dark:bg-emerald-950/30 px-5 py-3.5">
              <div className="flex items-center gap-3 min-w-0">
                {googleUser.photoURL ? (
                  <img
                    src={googleUser.photoURL}
                    alt={googleUser.displayName || 'Google Avatar'}
                    referrerPolicy="no-referrer"
                    className="h-9 w-9 rounded-full border border-emerald-300 object-cover"
                  />
                ) : (
                  <div className="flex h-9 w-9 items-center justify-center rounded-full bg-emerald-600 text-xs font-bold text-white">
                    {(googleUser.displayName || googleUser.email || 'G')[0].toUpperCase()}
                  </div>
                )}
                <div className="min-w-0">
                  <p className="text-xs font-bold text-slate-900 dark:text-white truncate">
                    {googleUser.displayName || 'Akun Google Terhubung'}
                  </p>
                  <p className="text-[11px] text-slate-600 dark:text-slate-300 truncate">
                    {googleUser.email}
                  </p>
                </div>
              </div>
              <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-emerald-700 dark:text-emerald-300">
                <CheckCircle2 className="h-4 w-4" />
                Google Drive Terhubung
              </span>
            </div>
          )}

          {/* CBT Quick Sync Cards */}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            {/* Backup Bank Soal */}
            <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 space-y-3">
              <div className="flex items-start justify-between gap-3">
                <div>
                  <h2 className="text-sm font-bold text-slate-900 dark:text-white flex items-center gap-2">
                    <CloudUpload className="h-4 w-4 text-blue-600 dark:text-blue-400" />
                    Cadangkan Bank Soal ke Google Drive
                  </h2>
                  <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                    Simpan salinan arsip paket ujian dan seluruh butir soal ke folder{' '}
                    <span className="font-semibold">{BACKUP_FOLDER_NAME}</span>.
                  </p>
                </div>
              </div>
              <div className="flex flex-col sm:flex-row gap-2.5 pt-1">
                <select
                  value={selectedBackupExamId}
                  onChange={(e) => setSelectedBackupExamId(e.target.value)}
                  className="flex-1 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-xs"
                >
                  <option value="ALL">Semua Paket Ujian ({exams.length} paket)</option>
                  {exams.map((ex) => (
                    <option key={ex.id} value={String(ex.id)}>
                      {ex.subject_name} — {ex.title} ({ex.question_count ?? 0} soal)
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  onClick={() =>
                    setConfirmModal({
                      kind: 'backup_bank',
                      examId: selectedBackupExamId,
                    })
                  }
                  disabled={exams.length === 0 || busyAction}
                  className="inline-flex items-center justify-center gap-1.5 rounded-lg bg-blue-600 px-4 py-2 text-xs font-semibold text-white hover:bg-blue-700 disabled:opacity-50 whitespace-nowrap"
                >
                  <Upload className="h-3.5 w-3.5" />
                  Backup ke Drive
                </button>
              </div>
            </div>

            {/* Backup & Auto-Sync Rekap Nilai + Jawaban Excel */}
            <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 space-y-3">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div>
                  <h2 className="text-sm font-bold text-slate-900 dark:text-white flex items-center gap-2">
                    <FileSpreadsheet className="h-4 w-4 text-emerald-600 dark:text-emerald-400" />
                    Unggah &amp; Auto-Sync Rekap Nilai + Jawaban (.xlsx)
                  </h2>
                  <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                    Mencakup skor akhir, matriks jawaban per anak per soal, skor biner, dan analisis
                    butir ke folder <span className="font-semibold">{BACKUP_FOLDER_NAME}</span>.
                  </p>
                </div>
                {autoRecapEnabled && (
                  <span className="inline-flex items-center gap-1 rounded bg-emerald-600 px-2 py-0.5 text-[10px] font-semibold text-white">
                    {autoRecapSyncing ? 'Menyinkron...' : 'Auto-Upload Aktif'}
                  </span>
                )}
              </div>

              <div className="flex flex-col sm:flex-row gap-2.5 pt-1">
                <select
                  value={selectedResultExamId}
                  onChange={(e) => {
                    autoRecapFingerprintRef.current = null;
                    setSelectedResultExamId(e.target.value);
                  }}
                  className="flex-1 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-xs"
                >
                  <option value="ALL">Semua Hasil Ujian</option>
                  {exams.map((ex) => (
                    <option key={ex.id} value={String(ex.id)}>
                      {ex.subject_name} — {ex.title}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  onClick={() =>
                    setConfirmModal({
                      kind: 'backup_results',
                      examId: selectedResultExamId,
                    })
                  }
                  disabled={busyAction}
                  className="inline-flex items-center justify-center gap-1.5 rounded-lg bg-emerald-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-emerald-700 disabled:opacity-50 whitespace-nowrap"
                >
                  <FileSpreadsheet className="h-3.5 w-3.5" />
                  Kirim Sekarang
                </button>
                {autoRecapEnabled ? (
                  <button
                    type="button"
                    onClick={() => {
                      setAutoRecapEnabled(false);
                      setAutoRecapStatus('Auto-Upload dihentikan oleh proktor.');
                    }}
                    className="inline-flex items-center justify-center gap-1.5 rounded-lg border border-rose-300 dark:border-rose-800 px-3 py-2 text-xs font-semibold text-rose-600 dark:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/40 whitespace-nowrap"
                  >
                    Matikan Auto
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={() =>
                      setConfirmModal({
                        kind: 'enable_auto_recap',
                        examId: selectedResultExamId,
                      })
                    }
                    disabled={busyAction}
                    className="inline-flex items-center justify-center gap-1.5 rounded-lg border border-emerald-300 dark:border-emerald-800 bg-emerald-50 dark:bg-emerald-950/40 px-3 py-2 text-xs font-semibold text-emerald-700 dark:text-emerald-300 hover:bg-emerald-100 dark:hover:bg-emerald-900/50 disabled:opacity-50 whitespace-nowrap"
                  >
                    <RefreshCw className="h-3.5 w-3.5" />
                    Auto-Upload
                  </button>
                )}
              </div>

              {autoRecapStatus && (
                <p className="text-[11px] text-slate-600 dark:text-slate-300">{autoRecapStatus}</p>
              )}
            </div>
          </div>

          {/* Google Drive File Explorer */}
          <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-hidden">
            {/* Toolbar */}
            <div className="border-b border-slate-200 dark:border-slate-800 p-4 space-y-3">
              <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
                {/* Breadcrumbs */}
                <div className="flex flex-wrap items-center gap-1 text-xs">
                  {breadcrumbs.map((crumb, idx) => (
                    <React.Fragment key={crumb.id}>
                      {idx > 0 && <span className="text-slate-400">/</span>}
                      <button
                        type="button"
                        onClick={() => handleBreadcrumbClick(idx)}
                        className={`rounded px-2 py-1 font-semibold transition-colors ${
                          idx === breadcrumbs.length - 1
                            ? 'bg-slate-100 dark:bg-slate-800 text-slate-900 dark:text-white'
                            : 'text-slate-500 hover:text-slate-900 dark:hover:text-white'
                        }`}
                      >
                        {crumb.name}
                      </button>
                    </React.Fragment>
                  ))}
                  {activeSearch && (
                    <span className="ml-2 text-slate-500 dark:text-slate-400">
                      · Hasil pencarian: &ldquo;{activeSearch}&rdquo;
                    </span>
                  )}
                </div>

                {/* Actions */}
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() =>
                      setConfirmModal({
                        kind: 'create_folder',
                        folderName: '',
                      })
                    }
                    className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 dark:border-slate-700 px-3 py-1.5 text-xs font-semibold hover:bg-slate-50 dark:hover:bg-slate-800"
                  >
                    <FolderPlus className="h-3.5 w-3.5" />
                    Folder Baru
                  </button>

                  <input
                    ref={uploadInputRef}
                    type="file"
                    className="hidden"
                    onChange={(e) => {
                      const f = e.target.files?.[0];
                      e.target.value = '';
                      if (f) {
                        setConfirmModal({ kind: 'upload_local', file: f });
                      }
                    }}
                  />
                  <button
                    type="button"
                    onClick={() => uploadInputRef.current?.click()}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 dark:bg-slate-100 px-3 py-1.5 text-xs font-semibold text-white dark:text-slate-900 hover:bg-slate-800 dark:hover:bg-slate-200"
                  >
                    <Upload className="h-3.5 w-3.5" />
                    Unggah File
                  </button>
                </div>
              </div>

              {/* Search & Filter Row */}
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div className="inline-flex rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 p-1">
                  {(
                    [
                      ['all', 'Semua'],
                      ['word', 'Word / Google Docs'],
                      ['folder', 'Folder'],
                      ['backup', 'Arsip CBT'],
                    ] as Array<[DriveFilterMode, string]>
                  ).map(([mode, label]) => (
                    <button
                      key={mode}
                      type="button"
                      onClick={() => setFilterMode(mode)}
                      className={`rounded-md px-2.5 py-1 text-xs font-semibold transition-colors ${
                        filterMode === mode
                          ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-white shadow-xs'
                          : 'text-slate-500 hover:text-slate-900 dark:hover:text-slate-200'
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>

                <form onSubmit={handleSearchSubmit} className="flex items-center gap-2">
                  <div className="relative">
                    <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" />
                    <input
                      type="text"
                      value={searchInput}
                      onChange={(e) => setSearchInput(e.target.value)}
                      placeholder="Cari nama file di Drive..."
                      className="w-56 sm:w-64 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 pl-8 pr-3 py-1.5 text-xs"
                    />
                  </div>
                  <button
                    type="submit"
                    className="rounded-lg border border-slate-300 dark:border-slate-700 px-3 py-1.5 text-xs font-semibold hover:bg-slate-50 dark:hover:bg-slate-800"
                  >
                    Cari
                  </button>
                  {activeSearch && (
                    <button
                      type="button"
                      onClick={() => {
                        setSearchInput('');
                        setActiveSearch('');
                      }}
                      className="rounded-lg px-2 py-1.5 text-xs text-slate-500 hover:text-slate-900 dark:hover:text-white"
                    >
                      Reset
                    </button>
                  )}
                </form>
              </div>
            </div>

            {/* File Table */}
            {loadingFiles && files.length === 0 ? (
              <div className="p-8 space-y-3">
                {[1, 2, 3, 4].map((n) => (
                  <div
                    key={n}
                    className="h-11 animate-pulse rounded-lg bg-slate-100 dark:bg-slate-800"
                  />
                ))}
              </div>
            ) : files.length === 0 ? (
              <div className="p-10 text-center text-xs text-slate-500 dark:text-slate-400">
                Tidak ada file ditemukan pada tampilan ini.
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead className="bg-slate-50 dark:bg-slate-800/60 text-slate-600 dark:text-slate-300">
                    <tr>
                      <th className="px-4 py-3 font-semibold">Nama File / Folder</th>
                      <th className="px-4 py-3 font-semibold">Ukuran</th>
                      <th className="px-4 py-3 font-semibold">Diubah</th>
                      <th className="px-4 py-3 font-semibold text-right">Aksi</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-200 dark:divide-slate-800">
                    {files.map((file) => {
                      const isFolder = file.mimeType === DRIVE_FOLDER_MIME;
                      const isWord = isWordOrGoogleDoc(file);
                      return (
                        <tr
                          key={file.id}
                          className="hover:bg-slate-50/70 dark:hover:bg-slate-800/40"
                        >
                          <td className="px-4 py-3">
                            <div className="flex items-center gap-2.5 min-w-0">
                              {isFolder ? (
                                <Folder className="h-4 w-4 text-amber-500 shrink-0" />
                              ) : (
                                <FileText className="h-4 w-4 text-blue-600 dark:text-blue-400 shrink-0" />
                              )}
                              {isFolder ? (
                                <button
                                  type="button"
                                  onClick={() => handleOpenFolder(file)}
                                  className="font-semibold text-slate-900 dark:text-white hover:text-blue-600 dark:hover:text-blue-400 truncate text-left"
                                >
                                  {file.name}
                                </button>
                              ) : (
                                <span className="font-medium text-slate-800 dark:text-slate-200 truncate">
                                  {file.name}
                                </span>
                              )}
                            </div>
                          </td>
                          <td className="px-4 py-3 font-mono tabular-nums text-slate-500 dark:text-slate-400">
                            {isFolder ? '-' : formatBytes(file.size)}
                          </td>
                          <td className="px-4 py-3 text-slate-500 dark:text-slate-400 whitespace-nowrap">
                            {file.modifiedTime
                              ? new Date(file.modifiedTime).toLocaleString('id-ID')
                              : '-'}
                          </td>
                          <td className="px-4 py-3 text-right">
                            <div className="inline-flex items-center gap-1.5">
                              {isWord && (
                                <button
                                  type="button"
                                  onClick={() => void handleOpenImportWordModal(file)}
                                  className="inline-flex items-center gap-1 rounded-md border border-blue-200 dark:border-blue-800 bg-blue-50 dark:bg-blue-950/50 px-2.5 py-1 text-[11px] font-semibold text-blue-700 dark:text-blue-300 hover:bg-blue-100 dark:hover:bg-blue-900/60"
                                >
                                  <FileUp className="h-3 w-3" />
                                  Impor ke Bank Soal
                                </button>
                              )}
                              {!isFolder && (
                                <button
                                  type="button"
                                  onClick={() => void handleDownloadFile(file)}
                                  className="rounded-md border border-slate-200 dark:border-slate-700 p-1.5 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800"
                                  title="Unduh file"
                                  aria-label={`Unduh ${file.name}`}
                                >
                                  <Download className="h-3.5 w-3.5" />
                                </button>
                              )}
                              <button
                                type="button"
                                onClick={() =>
                                  setConfirmModal({
                                    kind: 'rename',
                                    file,
                                    nextName: file.name,
                                  })
                                }
                                className="rounded-md border border-slate-200 dark:border-slate-700 p-1.5 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800"
                                title="Ubah nama"
                                aria-label={`Ubah nama ${file.name}`}
                              >
                                <Edit3 className="h-3.5 w-3.5" />
                              </button>
                              <button
                                type="button"
                                onClick={() => setConfirmModal({ kind: 'trash', file })}
                                className="rounded-md border border-rose-200 dark:border-rose-900 p-1.5 text-rose-600 hover:bg-rose-50 dark:hover:bg-rose-950"
                                title="Pindahkan ke Sampah"
                                aria-label={`Hapus ${file.name}`}
                              >
                                <Trash2 className="h-3.5 w-3.5" />
                              </button>
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}

            {nextPageToken && (
              <div className="border-t border-slate-200 dark:border-slate-800 p-3 text-center">
                <button
                  type="button"
                  disabled={loadingFiles}
                  onClick={() =>
                    void loadDriveFiles({ pageToken: nextPageToken, append: true })
                  }
                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 dark:border-slate-700 px-4 py-1.5 text-xs font-semibold hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-50"
                >
                  {loadingFiles ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : null}
                  Muat Lebih Banyak
                </button>
              </div>
            )}
          </div>
        </>
      )}

      {/* Explicit Confirmation Modal for ALL Drive Mutating/Destructive Actions */}
      {confirmModal && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/75 p-4"
          role="dialog"
          aria-modal="true"
        >
          <div className="w-full max-w-md rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-6 shadow-2xl space-y-4">
            <div className="flex items-start justify-between gap-3">
              <h3 className="text-base font-bold text-slate-900 dark:text-white">
                {confirmModal.kind === 'trash' && 'Konfirmasi Hapus File Google Drive'}
                {confirmModal.kind === 'rename' && 'Konfirmasi Ubah Nama di Google Drive'}
                {confirmModal.kind === 'create_folder' && 'Konfirmasi Buat Folder Baru'}
                {confirmModal.kind === 'upload_local' && 'Konfirmasi Unggah ke Google Drive'}
                {confirmModal.kind === 'backup_bank' && 'Konfirmasi Backup Bank Soal ke Drive'}
                {confirmModal.kind === 'backup_results' &&
                  'Konfirmasi Unggah Rekap Nilai & Jawaban ke Drive'}
                {confirmModal.kind === 'enable_auto_recap' &&
                  'Konfirmasi Aktifkan Auto-Upload Rekap ke Drive'}
              </h3>
              <button
                type="button"
                disabled={busyAction}
                onClick={() => setConfirmModal(null)}
                className="rounded-lg p-1 text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="text-xs text-slate-600 dark:text-slate-300 space-y-3">
              {confirmModal.kind === 'trash' && (
                <p className="leading-relaxed">
                  Apakah Anda yakin ingin memindahkan{' '}
                  <strong className="text-slate-900 dark:text-white">
                    &ldquo;{confirmModal.file.name}&rdquo;
                  </strong>{' '}
                  ke Sampah Google Drive Anda?
                </p>
              )}

              {confirmModal.kind === 'rename' && (
                <div className="space-y-2">
                  <p>
                    Ubah nama item{' '}
                    <strong className="text-slate-900 dark:text-white">
                      &ldquo;{confirmModal.file.name}&rdquo;
                    </strong>{' '}
                    di Google Drive menjadi:
                  </p>
                  <input
                    type="text"
                    value={confirmModal.nextName}
                    onChange={(e) =>
                      setConfirmModal({ ...confirmModal, nextName: e.target.value })
                    }
                    className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-xs text-slate-900 dark:text-white"
                  />
                </div>
              )}

              {confirmModal.kind === 'create_folder' && (
                <div className="space-y-2">
                  <p>
                    Buat folder baru di dalam{' '}
                    <strong className="text-slate-900 dark:text-white">
                      {currentFolder.name}
                    </strong>{' '}
                    pada Google Drive Anda:
                  </p>
                  <input
                    type="text"
                    value={confirmModal.folderName}
                    onChange={(e) =>
                      setConfirmModal({ ...confirmModal, folderName: e.target.value })
                    }
                    placeholder="Contoh: Bank Soal ASAS 2026"
                    className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-xs text-slate-900 dark:text-white"
                  />
                </div>
              )}

              {confirmModal.kind === 'upload_local' && (
                <p className="leading-relaxed">
                  Unggah file{' '}
                  <strong className="text-slate-900 dark:text-white">
                    {confirmModal.file.name}
                  </strong>{' '}
                  ({formatBytes(String(confirmModal.file.size))}) ke folder{' '}
                  <strong className="text-slate-900 dark:text-white">{currentFolder.name}</strong>{' '}
                  di Google Drive?
                </p>
              )}

              {confirmModal.kind === 'backup_bank' && (
                <p className="leading-relaxed">
                  Sistem akan membuat/memperbarui folder{' '}
                  <strong className="text-slate-900 dark:text-white">{BACKUP_FOLDER_NAME}</strong>{' '}
                  di Google Drive Anda dan mengunggah file arsip JSON untuk{' '}
                  <strong className="text-slate-900 dark:text-white">
                    {confirmModal.examId === 'ALL'
                      ? `seluruh ${exams.length} paket ujian`
                      : exams.find((e) => String(e.id) === confirmModal.examId)?.subject_name ||
                        'paket ujian terpilih'}
                  </strong>
                  .
                </p>
              )}

              {confirmModal.kind === 'backup_results' && (
                <p className="leading-relaxed">
                  Sistem akan membuat file Excel multi-sheet berisi{' '}
                  <strong className="text-slate-900 dark:text-white">
                    Rekap Nilai + Jawaban Per Anak Per Soal + Skor Butir + Analisis Butir
                  </strong>{' '}
                  lalu mengunggahnya ke folder{' '}
                  <strong className="text-slate-900 dark:text-white">{BACKUP_FOLDER_NAME}</strong>{' '}
                  di Google Drive Anda.
                </p>
              )}

              {confirmModal.kind === 'enable_auto_recap' && (
                <p className="leading-relaxed">
                  Selama halaman Google Drive ini terbuka dan akun Google Anda terhubung, sistem
                  akan memeriksa hasil ujian baru setiap 30 detik dan otomatis membuat atau
                  memperbarui file Excel gabungan{' '}
                  <strong className="text-slate-900 dark:text-white">
                    Rekap Nilai &amp; Jawaban Per Soal
                  </strong>{' '}
                  di folder{' '}
                  <strong className="text-slate-900 dark:text-white">{BACKUP_FOLDER_NAME}</strong>.
                </p>
              )}
            </div>

            <div className="flex items-center justify-end gap-2.5 pt-2">
              <button
                type="button"
                disabled={busyAction}
                onClick={() => setConfirmModal(null)}
                className="rounded-lg border border-slate-300 dark:border-slate-700 px-4 py-2 text-xs font-semibold hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-50"
              >
                Batal
              </button>
              <button
                type="button"
                disabled={busyAction}
                onClick={() => void executeConfirmedDriveMutation()}
                className={`inline-flex items-center gap-1.5 rounded-lg px-4 py-2 text-xs font-semibold text-white disabled:opacity-50 ${
                  confirmModal.kind === 'trash'
                    ? 'bg-rose-600 hover:bg-rose-700'
                    : 'bg-blue-600 hover:bg-blue-700'
                }`}
              >
                {busyAction && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                {confirmModal.kind === 'trash' ? 'Ya, Pindahkan ke Sampah' : 'Konfirmasi & Jalankan'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Import Word (.docx / Google Docs) from Drive Modal */}
      {importModal && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/80 p-4"
          role="dialog"
          aria-modal="true"
        >
          <div className="w-full max-w-2xl rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-6 shadow-2xl space-y-4">
            <div className="flex items-start justify-between gap-3 border-b border-slate-200 dark:border-slate-800 pb-3">
              <div>
                <h3 className="text-base font-bold text-slate-900 dark:text-white">
                  Impor Soal dari Google Drive
                </h3>
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  Sumber file: <span className="font-semibold">{importModal.file.name}</span>
                </p>
              </div>
              <button
                type="button"
                disabled={importModal.importing}
                onClick={() => setImportModal(null)}
                className="rounded-lg p-1 text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            {importModal.progress && (
              <div className="flex items-center gap-2.5 rounded-lg border border-blue-200 bg-blue-50 dark:border-blue-900 dark:bg-blue-950/40 px-4 py-3 text-xs text-blue-800 dark:text-blue-200">
                <Loader2 className="h-4 w-4 animate-spin shrink-0" />
                <span>{importModal.progress}</span>
              </div>
            )}

            {importModal.error && (
              <div className="rounded-lg border border-rose-300 bg-rose-50 dark:border-rose-900 dark:bg-rose-950/40 px-4 py-3 text-xs text-rose-700 dark:text-rose-200">
                {importModal.error}
              </div>
            )}

            {!importModal.parsing && importModal.questions.length > 0 && (
              <div className="space-y-4">
                <div className="rounded-lg border border-emerald-200 dark:border-emerald-900 bg-emerald-50/70 dark:bg-emerald-950/30 px-4 py-3 text-xs text-emerald-800 dark:text-emerald-200">
                  Terdeteksi <strong>{importModal.questions.length} butir soal</strong> (
                  {importModal.formatLabel}).
                </div>

                <div>
                  <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1.5">
                    Pilih Paket Ujian Tujuan:
                  </label>
                  <select
                    value={importModal.targetExamId}
                    onChange={(e) =>
                      setImportModal({ ...importModal, targetExamId: Number(e.target.value) })
                    }
                    className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-xs"
                  >
                    {exams.map((ex) => (
                      <option key={ex.id} value={ex.id}>
                        {ex.subject_name} — {ex.title} ({ex.question_count ?? 0} soal)
                      </option>
                    ))}
                  </select>
                </div>

                <label className="inline-flex items-center gap-2 text-xs text-slate-700 dark:text-slate-300 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={importModal.replaceExisting}
                    onChange={(e) =>
                      setImportModal({ ...importModal, replaceExisting: e.target.checked })
                    }
                    className="h-4 w-4 accent-blue-600"
                  />
                  Ganti seluruh soal lama pada paket ujian tujuan (jika tidak dicentang, soal akan
                  ditambahkan di nomor berikutnya)
                </label>

                <div className="max-h-48 overflow-y-auto rounded-lg border border-slate-200 dark:border-slate-800 divide-y divide-slate-200 dark:divide-slate-800 text-xs">
                  {importModal.questions.slice(0, 8).map((q, idx) => (
                    <div key={q.temp_id} className="px-3 py-2 flex items-center justify-between gap-2">
                      <span className="truncate">
                        <strong className="font-mono text-blue-600 dark:text-blue-400 mr-1.5">
                          #{idx + 1}
                        </strong>
                        {q.question_text}
                      </span>
                      <span className="font-mono font-semibold text-emerald-600 dark:text-emerald-400 shrink-0">
                        Kunci: {q.correct_answer}
                      </span>
                    </div>
                  ))}
                  {importModal.questions.length > 8 && (
                    <div className="px-3 py-2 text-center text-slate-500">
                      + {importModal.questions.length - 8} soal lainnya
                    </div>
                  )}
                </div>
              </div>
            )}

            <div className="flex items-center justify-end gap-2.5 pt-2">
              <button
                type="button"
                disabled={importModal.importing}
                onClick={() => setImportModal(null)}
                className="rounded-lg border border-slate-300 dark:border-slate-700 px-4 py-2 text-xs font-semibold hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-50"
              >
                Tutup
              </button>
              {importModal.questions.length > 0 && (
                <button
                  type="button"
                  disabled={importModal.importing || !importModal.targetExamId}
                  onClick={() => void handleConfirmImportFromDrive()}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-blue-600 px-4 py-2 text-xs font-semibold text-white hover:bg-blue-700 disabled:opacity-50"
                >
                  {importModal.importing && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                  Impor {importModal.questions.length} Soal ke Bank Soal
                </button>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
