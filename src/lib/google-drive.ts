import { getApp, getApps, initializeApp } from 'firebase/app';
import {
  getAuth,
  GoogleAuthProvider,
  onAuthStateChanged,
  signInWithPopup,
  type User,
} from 'firebase/auth';
import firebaseConfig from '../../firebase-applet-config.json';

export const GOOGLE_DRIVE_SCOPES = [
  'https://www.googleapis.com/auth/drive',
  'https://www.googleapis.com/auth/drive.activity',
  'https://www.googleapis.com/auth/drive.activity.readonly',
  'https://www.googleapis.com/auth/drive.appdata',
  'https://www.googleapis.com/auth/drive.apps.readonly',
  'https://www.googleapis.com/auth/drive.file',
  'https://www.googleapis.com/auth/drive.install',
  'https://www.googleapis.com/auth/drive.meet.readonly',
  'https://www.googleapis.com/auth/drive.metadata',
  'https://www.googleapis.com/auth/drive.metadata.readonly',
  'https://www.googleapis.com/auth/drive.photos.readonly',
  'https://www.googleapis.com/auth/drive.readonly',
  'https://www.googleapis.com/auth/drive.scripts',
] as const;

const app = getApps().length > 0 ? getApp() : initializeApp(firebaseConfig);
const auth = getAuth(app);

const provider = new GoogleAuthProvider();
for (const scope of GOOGLE_DRIVE_SCOPES) {
  provider.addScope(scope);
}
provider.setCustomParameters({
  include_granted_scopes: 'true',
  prompt: 'select_account',
});

let isSigningIn = false;
let cachedAccessToken: string | null = null;

export function initGoogleDriveAuth(
  onAuthSuccess?: (user: User, token: string) => void,
  onAuthFailure?: (user: User | null) => void
) {
  return onAuthStateChanged(auth, (user: User | null) => {
    if (user) {
      if (cachedAccessToken) {
        onAuthSuccess?.(user, cachedAccessToken);
      } else if (!isSigningIn) {
        cachedAccessToken = null;
        onAuthFailure?.(user);
      }
    } else {
      cachedAccessToken = null;
      onAuthFailure?.(null);
    }
  });
}

export async function googleDriveSignIn(): Promise<{ user: User; accessToken: string }> {
  try {
    isSigningIn = true;
    const result = await signInWithPopup(auth, provider);
    const credential = GoogleAuthProvider.credentialFromResult(result);
    if (!credential?.accessToken) {
      throw new Error('Gagal mendapatkan token akses Google Drive dari autentikasi Google.');
    }
    cachedAccessToken = credential.accessToken;
    return { user: result.user, accessToken: cachedAccessToken };
  } finally {
    isSigningIn = false;
  }
}

export function getGoogleDriveAccessToken(): string | null {
  return cachedAccessToken;
}

export function clearGoogleDriveToken(): void {
  cachedAccessToken = null;
}

export async function googleDriveLogout(): Promise<void> {
  cachedAccessToken = null;
  await auth.signOut();
}

export interface DriveFileItem {
  id: string;
  name: string;
  mimeType: string;
  size?: string;
  modifiedTime?: string;
  webViewLink?: string;
  iconLink?: string;
  parents?: string[];
}

export const DRIVE_FOLDER_MIME = 'application/vnd.google-apps.folder';
export const GOOGLE_DOC_MIME = 'application/vnd.google-apps.document';
export const DOCX_MIME =
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
export const XLSX_MIME =
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

export class DriveAuthExpiredError extends Error {
  constructor(message = 'Sesi akses Google Drive telah kedaluwarsa. Silakan Sign in kembali.') {
    super(message);
    this.name = 'DriveAuthExpiredError';
  }
}

async function handleDriveResponse(res: Response): Promise<any> {
  if (res.status === 401) {
    cachedAccessToken = null;
    throw new DriveAuthExpiredError();
  }
  if (!res.ok) {
    const errJson = await res.json().catch(() => null);
    const msg =
      errJson?.error?.message ||
      errJson?.message ||
      `Permintaan Google Drive gagal (HTTP ${res.status})`;
    throw new Error(msg);
  }
  if (res.status === 204) return null;
  return res.json();
}

function escapeDriveQuery(val: string): string {
  return val.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

export type DriveFilterMode = 'all' | 'word' | 'folder' | 'backup';

export async function listDriveFiles(params: {
  accessToken: string;
  folderId?: string;
  search?: string;
  filterMode?: DriveFilterMode;
  pageToken?: string;
  pageSize?: number;
}): Promise<{ files: DriveFileItem[]; nextPageToken?: string }> {
  const clauses: string[] = ['trashed = false'];

  if (params.search && params.search.trim()) {
    clauses.push(`name contains '${escapeDriveQuery(params.search.trim())}'`);
  } else if (params.folderId) {
    clauses.push(`'${escapeDriveQuery(params.folderId)}' in parents`);
  } else if (params.filterMode === 'all' || !params.filterMode) {
    clauses.push(`'root' in parents`);
  }

  if (params.filterMode === 'word') {
    clauses.push(
      `(mimeType = '${DOCX_MIME}' or mimeType = '${GOOGLE_DOC_MIME}' or name contains '.docx')`
    );
  } else if (params.filterMode === 'folder') {
    clauses.push(`mimeType = '${DRIVE_FOLDER_MIME}'`);
  } else if (params.filterMode === 'backup') {
    clauses.push(
      `(name contains 'CBT_' or name contains 'Backup_CBT' or name contains 'Rekap_Nilai')`
    );
  }

  const url = new URL('https://www.googleapis.com/drive/v3/files');
  url.searchParams.set('q', clauses.join(' and '));
  url.searchParams.set('orderBy', 'folder,modifiedTime desc');
  url.searchParams.set('pageSize', String(params.pageSize || 40));
  url.searchParams.set(
    'fields',
    'nextPageToken,files(id,name,mimeType,size,modifiedTime,webViewLink,iconLink,parents)'
  );
  url.searchParams.set('supportsAllDrives', 'true');
  url.searchParams.set('includeItemsFromAllDrives', 'true');
  if (params.pageToken) {
    url.searchParams.set('pageToken', params.pageToken);
  }

  const res = await fetch(url.toString(), {
    headers: { Authorization: `Bearer ${params.accessToken}` },
  });
  const data = await handleDriveResponse(res);
  return {
    files: Array.isArray(data?.files) ? data.files : [],
    nextPageToken: data?.nextPageToken,
  };
}

export async function createDriveFolder(params: {
  accessToken: string;
  name: string;
  parentId?: string;
}): Promise<DriveFileItem> {
  const metadata: Record<string, any> = {
    name: params.name.trim(),
    mimeType: DRIVE_FOLDER_MIME,
  };
  if (params.parentId && params.parentId !== 'root') {
    metadata.parents = [params.parentId];
  }
  const res = await fetch(
    'https://www.googleapis.com/drive/v3/files?fields=id,name,mimeType,modifiedTime,webViewLink,parents',
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${params.accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(metadata),
    }
  );
  return handleDriveResponse(res);
}

export async function findOrCreateDriveFolder(
  accessToken: string,
  folderName: string,
  parentId = 'root'
): Promise<DriveFileItem> {
  const q = [
    'trashed = false',
    `mimeType = '${DRIVE_FOLDER_MIME}'`,
    `name = '${escapeDriveQuery(folderName)}'`,
    `'${escapeDriveQuery(parentId)}' in parents`,
  ].join(' and ');

  const searchUrl = new URL('https://www.googleapis.com/drive/v3/files');
  searchUrl.searchParams.set('q', q);
  searchUrl.searchParams.set('pageSize', '1');
  searchUrl.searchParams.set('fields', 'files(id,name,mimeType,modifiedTime,webViewLink,parents)');

  const res = await fetch(searchUrl.toString(), {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  const data = await handleDriveResponse(res);
  if (Array.isArray(data?.files) && data.files.length > 0) {
    return data.files[0];
  }
  return createDriveFolder({ accessToken, name: folderName, parentId });
}

export async function uploadFileToDrive(params: {
  accessToken: string;
  name: string;
  mimeType: string;
  content: Blob | string | ArrayBuffer | Uint8Array;
  folderId?: string;
}): Promise<DriveFileItem> {
  const metadata: Record<string, any> = {
    name: params.name,
    mimeType: params.mimeType,
  };
  if (params.folderId && params.folderId !== 'root') {
    metadata.parents = [params.folderId];
  }

  let blob: Blob;
  if (params.content instanceof Blob) {
    blob = params.content;
  } else if (params.content instanceof Uint8Array) {
    blob = new Blob([params.content.buffer as ArrayBuffer], { type: params.mimeType });
  } else {
    blob = new Blob([params.content], { type: params.mimeType });
  }

  const form = new FormData();
  form.append(
    'metadata',
    new Blob([JSON.stringify(metadata)], { type: 'application/json;charset=UTF-8' })
  );
  form.append('file', blob);

  const res = await fetch(
    'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name,mimeType,size,modifiedTime,webViewLink,parents',
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${params.accessToken}`,
      },
      body: form,
    }
  );
  return handleDriveResponse(res);
}

export async function upsertFileInDriveFolder(params: {
  accessToken: string;
  name: string;
  mimeType: string;
  content: Blob | string | ArrayBuffer | Uint8Array;
  folderId: string;
}): Promise<{ file: DriveFileItem; updated: boolean }> {
  const q = [
    'trashed = false',
    `name = '${escapeDriveQuery(params.name)}'`,
    `'${escapeDriveQuery(params.folderId)}' in parents`,
  ].join(' and ');

  const searchUrl = new URL('https://www.googleapis.com/drive/v3/files');
  searchUrl.searchParams.set('q', q);
  searchUrl.searchParams.set('pageSize', '1');
  searchUrl.searchParams.set('fields', 'files(id,name,mimeType,size,modifiedTime,webViewLink,parents)');

  const searchRes = await fetch(searchUrl.toString(), {
    headers: { Authorization: `Bearer ${params.accessToken}` },
  });
  const searchData = await handleDriveResponse(searchRes);
  const existing = Array.isArray(searchData?.files) ? searchData.files[0] : undefined;

  if (!existing?.id) {
    const created = await uploadFileToDrive(params);
    return { file: created, updated: false };
  }

  let blob: Blob;
  if (params.content instanceof Blob) {
    blob = params.content;
  } else if (params.content instanceof Uint8Array) {
    blob = new Blob([params.content.buffer as ArrayBuffer], { type: params.mimeType });
  } else {
    blob = new Blob([params.content], { type: params.mimeType });
  }

  const patchRes = await fetch(
    `https://www.googleapis.com/upload/drive/v3/files/${encodeURIComponent(existing.id)}?uploadType=media&fields=id,name,mimeType,size,modifiedTime,webViewLink,parents`,
    {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${params.accessToken}`,
        'Content-Type': params.mimeType,
      },
      body: blob,
    }
  );
  const updatedFile = await handleDriveResponse(patchRes);
  return { file: updatedFile, updated: true };
}

export async function downloadDriveFileBlob(
  accessToken: string,
  file: Pick<DriveFileItem, 'id' | 'name' | 'mimeType'>
): Promise<{ blob: Blob; fileName: string }> {
  let url = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(file.id)}?alt=media`;
  let fileName = file.name;

  if (file.mimeType === GOOGLE_DOC_MIME) {
    url = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(file.id)}/export?mimeType=${encodeURIComponent(DOCX_MIME)}`;
    if (!fileName.toLowerCase().endsWith('.docx')) {
      fileName = `${fileName}.docx`;
    }
  }

  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (res.status === 401) {
    cachedAccessToken = null;
    throw new DriveAuthExpiredError();
  }
  if (!res.ok) {
    const errJson = await res.json().catch(() => null);
    throw new Error(
      errJson?.error?.message || `Gagal mengunduh file dari Google Drive (HTTP ${res.status})`
    );
  }
  const blob = await res.blob();
  return { blob, fileName };
}

export async function renameDriveFile(
  accessToken: string,
  fileId: string,
  newName: string
): Promise<DriveFileItem> {
  const res = await fetch(
    `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?fields=id,name,mimeType,size,modifiedTime,webViewLink,parents`,
    {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ name: newName.trim() }),
    }
  );
  return handleDriveResponse(res);
}

export async function trashDriveFile(accessToken: string, fileId: string): Promise<void> {
  const res = await fetch(
    `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}`,
    {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ trashed: true }),
    }
  );
  await handleDriveResponse(res);
}
