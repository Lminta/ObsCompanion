import type { GoogleDriveCredentials } from "../types.ts";
import { bytesToBase64, sha256Bytes } from "../utils/hash.ts";
import { basenameVaultPath, dirnameVaultPath, normalizeVaultPath } from "../utils/path.ts";
import type { HttpClient, RemoteFileMeta, StorageProvider } from "./interfaces.ts";

const DRIVE_API = "https://www.googleapis.com/drive/v3";
const DRIVE_UPLOAD_API = "https://www.googleapis.com/upload/drive/v3";
const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
const GOOGLE_AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const FOLDER_MIME = "application/vnd.google-apps.folder";

export const GOOGLE_DRIVE_SCOPE = "https://www.googleapis.com/auth/drive.file";

function base64UrlEncode(bytes: Uint8Array): string {
  return bytesToBase64(bytes)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

function hexToBytes(hex: string): Uint8Array {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

/** Generate OAuth2 PKCE verifier & S256 challenge (zero Node deps, works on Android & Linux). */
export function createPkcePair(): { verifier: string; challenge: string } {
  const random = new Uint8Array(32);
  if (typeof globalThis.crypto?.getRandomValues === "function") {
    globalThis.crypto.getRandomValues(random);
  } else {
    for (let i = 0; i < random.length; i++) {
      random[i] = Math.floor(Math.random() * 256);
    }
  }
  const verifier = base64UrlEncode(random);
  const digestHex = sha256Bytes(new TextEncoder().encode(verifier));
  const challenge = base64UrlEncode(hexToBytes(digestHex));
  return { verifier, challenge };
}

export function buildGoogleAuthUrl(params: {
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  state: string;
  scope?: string;
}): string {
  const query = new URLSearchParams({
    client_id: params.clientId,
    redirect_uri: params.redirectUri,
    response_type: "code",
    scope: params.scope ?? GOOGLE_DRIVE_SCOPE,
    access_type: "offline",
    prompt: "consent",
    code_challenge: params.codeChallenge,
    code_challenge_method: "S256",
    state: params.state,
  });
  return `${GOOGLE_AUTH_URL}?${query.toString()}`;
}

export async function exchangeGoogleAuthCode(
  http: HttpClient,
  params: {
    clientId: string;
    clientSecret?: string;
    code: string;
    codeVerifier: string;
    redirectUri: string;
  },
): Promise<{ accessToken: string; refreshToken?: string; expiresAt: number }> {
  const form = new URLSearchParams({
    client_id: params.clientId,
    code: params.code,
    code_verifier: params.codeVerifier,
    redirect_uri: params.redirectUri,
    grant_type: "authorization_code",
  });
  if (params.clientSecret) {
    form.set("client_secret", params.clientSecret);
  }

  const res = await http.request({
    url: GOOGLE_TOKEN_URL,
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: form.toString(),
  });

  if (res.status < 200 || res.status >= 300) {
    throw new Error(`Google OAuth token exchange failed (${res.status}): ${res.text()}`);
  }

  const data = res.json<{
    access_token: string;
    refresh_token?: string;
    expires_in: number;
  }>();

  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token,
    expiresAt: Date.now() + Math.max(60, data.expires_in - 60) * 1000,
  };
}

interface DriveFileResource {
  id: string;
  name: string;
  mimeType: string;
  parents?: string[];
  md5Checksum?: string;
  size?: string;
  modifiedTime?: string;
  appProperties?: Record<string, string>;
}

function escapeDriveQuery(val: string): string {
  return val.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
}

function guessMimeType(vaultPath: string): string {
  const lower = vaultPath.toLowerCase();
  if (lower.endsWith(".md") || lower.endsWith(".markdown")) return "text/markdown";
  if (lower.endsWith(".json") || lower.endsWith(".canvas")) return "application/json";
  if (lower.endsWith(".txt")) return "text/plain";
  if (lower.endsWith(".png")) return "image/png";
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
  if (lower.endsWith(".webp")) return "image/webp";
  if (lower.endsWith(".pdf")) return "application/pdf";
  if (lower.endsWith(".webm")) return "audio/webm";
  if (lower.endsWith(".ogg")) return "audio/ogg";
  if (lower.endsWith(".m4a") || lower.endsWith(".mp4")) return "audio/mp4";
  if (lower.endsWith(".mp3")) return "audio/mpeg";
  if (lower.endsWith(".wav")) return "audio/wav";
  return "application/octet-stream";
}

function buildMultipartBody(
  metadata: Record<string, unknown>,
  content: Uint8Array,
  contentType: string,
): { boundary: string; body: Uint8Array } {
  const boundary = `obs_companion_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
  const enc = new TextEncoder();
  const preamble = enc.encode(
    `--${boundary}\r\n` +
      `Content-Type: application/json; charset=UTF-8\r\n\r\n` +
      `${JSON.stringify(metadata)}\r\n` +
      `--${boundary}\r\n` +
      `Content-Type: ${contentType}\r\n\r\n`,
  );
  const epilogue = enc.encode(`\r\n--${boundary}--\r\n`);

  const body = new Uint8Array(preamble.length + content.length + epilogue.length);
  body.set(preamble, 0);
  body.set(content, preamble.length);
  body.set(epilogue, preamble.length + content.length);
  return { boundary, body };
}

export interface GoogleDriveProviderOptions {
  http: HttpClient;
  credentials: GoogleDriveCredentials;
  onCredentialsUpdated?: (creds: GoogleDriveCredentials) => Promise<void> | void;
}

export class GoogleDriveProvider implements StorageProvider {
  readonly name = "google-drive";
  private readonly http: HttpClient;
  private readonly creds: GoogleDriveCredentials;
  private readonly onCredentialsUpdated?: (creds: GoogleDriveCredentials) => Promise<void> | void;
  private readonly folderCache = new Map<string, string>();
  private vaultFolderId?: string;

  constructor(opts: GoogleDriveProviderOptions) {
    this.http = opts.http;
    this.creds = { ...opts.credentials };
    this.onCredentialsUpdated = opts.onCredentialsUpdated;
    this.vaultFolderId = this.creds.vaultFolderId;
  }

  private async getAccessToken(): Promise<string> {
    if (
      this.creds.accessToken &&
      this.creds.accessTokenExpiresAt &&
      Date.now() < this.creds.accessTokenExpiresAt - 60_000
    ) {
      return this.creds.accessToken;
    }

    if (!this.creds.refreshToken) {
      throw new Error("Google Drive refreshToken is missing. Please reconnect Google Drive.");
    }

    const form = new URLSearchParams({
      client_id: this.creds.clientId,
      refresh_token: this.creds.refreshToken,
      grant_type: "refresh_token",
    });
    if (this.creds.clientSecret) {
      form.set("client_secret", this.creds.clientSecret);
    }

    const res = await this.http.request({
      url: GOOGLE_TOKEN_URL,
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: form.toString(),
    });

    if (res.status < 200 || res.status >= 300) {
      throw new Error(`Google Drive token refresh failed (${res.status}): ${res.text()}`);
    }

    const data = res.json<{ access_token: string; expires_in: number }>();
    this.creds.accessToken = data.access_token;
    this.creds.accessTokenExpiresAt = Date.now() + Math.max(60, data.expires_in - 60) * 1000;
    await this.onCredentialsUpdated?.({ ...this.creds });
    return this.creds.accessToken;
  }

  private async authHeaders(extra?: Record<string, string>): Promise<Record<string, string>> {
    const token = await this.getAccessToken();
    return {
      Authorization: `Bearer ${token}`,
      ...extra,
    };
  }

  private async findOrCreateFolder(name: string, parentId?: string): Promise<string> {
    const parentClause = parentId ? `'${escapeDriveQuery(parentId)}' in parents` : `'root' in parents`;
    const q = `mimeType='${FOLDER_MIME}' and name='${escapeDriveQuery(name)}' and ${parentClause} and trashed=false`;
    const listUrl = `${DRIVE_API}/files?${new URLSearchParams({
      q,
      fields: "files(id,name)",
      pageSize: "10",
    }).toString()}`;

    const listRes = await this.http.request({
      url: listUrl,
      method: "GET",
      headers: await this.authHeaders(),
    });
    if (listRes.status < 200 || listRes.status >= 300) {
      throw new Error(`Drive folder search failed (${listRes.status}): ${listRes.text()}`);
    }

    const found = listRes.json<{ files: Array<{ id: string; name: string }> }>().files;
    if (found.length > 0) {
      return found[0].id;
    }

    const createRes = await this.http.request({
      url: `${DRIVE_API}/files?fields=id,name`,
      method: "POST",
      headers: await this.authHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({
        name,
        mimeType: FOLDER_MIME,
        ...(parentId ? { parents: [parentId] } : {}),
      }),
    });
    if (createRes.status < 200 || createRes.status >= 300) {
      throw new Error(`Drive folder creation failed (${createRes.status}): ${createRes.text()}`);
    }
    return createRes.json<{ id: string }>().id;
  }

  async ensureInitialized(): Promise<void> {
    if (this.vaultFolderId) {
      this.folderCache.set("", this.vaultFolderId);
      return;
    }
    const rootName = this.creds.rootFolderName || "ObsCompanion";
    const vaultName = this.creds.vaultFolderName || "Vault";
    const rootId = await this.findOrCreateFolder(rootName);
    const vaultId = await this.findOrCreateFolder(vaultName, rootId);
    this.vaultFolderId = vaultId;
    this.creds.vaultFolderId = vaultId;
    this.folderCache.set("", vaultId);
    await this.onCredentialsUpdated?.({ ...this.creds });
  }

  private async ensureFolderPath(vaultDir: string): Promise<string> {
    await this.ensureInitialized();
    const norm = normalizeVaultPath(vaultDir);
    if (!norm) return this.vaultFolderId!;

    const cached = this.folderCache.get(norm);
    if (cached) return cached;

    const segments = norm.split("/");
    let currentPath = "";
    let parentId = this.vaultFolderId!;

    for (const seg of segments) {
      currentPath = currentPath ? `${currentPath}/${seg}` : seg;
      const existing = this.folderCache.get(currentPath);
      if (existing) {
        parentId = existing;
      } else {
        parentId = await this.findOrCreateFolder(seg, parentId);
        this.folderCache.set(currentPath, parentId);
      }
    }
    return parentId;
  }

  private async listDirectChildren(folderId: string): Promise<DriveFileResource[]> {
    const results: DriveFileResource[] = [];
    let pageToken: string | undefined;

    do {
      const params = new URLSearchParams({
        q: `'${escapeDriveQuery(folderId)}' in parents and trashed=false`,
        fields: "nextPageToken,files(id,name,mimeType,parents,md5Checksum,size,modifiedTime,appProperties)",
        pageSize: "1000",
      });
      if (pageToken) params.set("pageToken", pageToken);

      const res = await this.http.request({
        url: `${DRIVE_API}/files?${params.toString()}`,
        method: "GET",
        headers: await this.authHeaders(),
      });
      if (res.status < 200 || res.status >= 300) {
        throw new Error(`Drive listFiles failed (${res.status}): ${res.text()}`);
      }
      const data = res.json<{ nextPageToken?: string; files?: DriveFileResource[] }>();
      if (data.files) results.push(...data.files);
      pageToken = data.nextPageToken;
    } while (pageToken);

    return results;
  }

  async listFiles(): Promise<RemoteFileMeta[]> {
    await this.ensureInitialized();
    this.folderCache.clear();
    this.folderCache.set("", this.vaultFolderId!);

    const files: RemoteFileMeta[] = [];
    const queue: Array<{ folderId: string; prefix: string }> = [
      { folderId: this.vaultFolderId!, prefix: "" },
    ];

    while (queue.length > 0) {
      const current = queue.shift()!;
      const children = await this.listDirectChildren(current.folderId);

      for (const child of children) {
        const relPath = current.prefix ? `${current.prefix}/${child.name}` : child.name;
        if (child.mimeType === FOLDER_MIME) {
          this.folderCache.set(relPath, child.id);
          queue.push({ folderId: child.id, prefix: relPath });
        } else {
          files.push({
            id: child.id,
            path: normalizeVaultPath(relPath),
            sha256: child.appProperties?.obsSha256,
            md5: child.md5Checksum,
            size: child.size ? Number(child.size) : 0,
            modifiedTime: child.modifiedTime ? Date.parse(child.modifiedTime) : 0,
          });
        }
      }
    }

    return files;
  }

  async downloadFile(remote: RemoteFileMeta): Promise<Uint8Array> {
    const res = await this.http.request({
      url: `${DRIVE_API}/files/${encodeURIComponent(remote.id)}?alt=media`,
      method: "GET",
      headers: await this.authHeaders(),
    });
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`Drive download failed for ${remote.path} (${res.status}): ${res.text()}`);
    }
    return res.body;
  }

  async uploadFile(
    vaultPath: string,
    data: Uint8Array,
    sha256: string,
    existingId?: string,
  ): Promise<RemoteFileMeta> {
    await this.ensureInitialized();
    const norm = normalizeVaultPath(vaultPath);
    const mimeType = guessMimeType(norm);
    const name = basenameVaultPath(norm);

    const metadata: Record<string, unknown> = {
      name,
      mimeType,
      appProperties: {
        obsPath: norm,
        obsSha256: sha256,
      },
    };

    let url: string;
    let method: "POST" | "PATCH";

    if (existingId) {
      url = `${DRIVE_UPLOAD_API}/files/${encodeURIComponent(existingId)}?uploadType=multipart&fields=id,name,md5Checksum,size,modifiedTime,appProperties`;
      method = "PATCH";
    } else {
      const parentId = await this.ensureFolderPath(dirnameVaultPath(norm));
      metadata.parents = [parentId];
      url = `${DRIVE_UPLOAD_API}/files?uploadType=multipart&fields=id,name,md5Checksum,size,modifiedTime,appProperties`;
      method = "POST";
    }

    const { boundary, body } = buildMultipartBody(metadata, data, mimeType);
    const res = await this.http.request({
      url,
      method,
      headers: await this.authHeaders({
        "Content-Type": `multipart/related; boundary=${boundary}`,
      }),
      body,
    });

    if (res.status < 200 || res.status >= 300) {
      throw new Error(`Drive upload failed for ${norm} (${res.status}): ${res.text()}`);
    }

    const created = res.json<DriveFileResource>();
    return {
      id: created.id,
      path: norm,
      sha256: created.appProperties?.obsSha256 ?? sha256,
      md5: created.md5Checksum,
      size: created.size ? Number(created.size) : data.length,
      modifiedTime: created.modifiedTime ? Date.parse(created.modifiedTime) : Date.now(),
    };
  }

  /** Soft-deletes by moving to Google Drive Trash for safety. */
  async deleteFile(remote: RemoteFileMeta): Promise<void> {
    const res = await this.http.request({
      url: `${DRIVE_API}/files/${encodeURIComponent(remote.id)}`,
      method: "PATCH",
      headers: await this.authHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({ trashed: true }),
    });
    if (res.status < 200 || res.status >= 300 && res.status !== 404) {
      throw new Error(`Drive trash failed for ${remote.path} (${res.status}): ${res.text()}`);
    }
  }
}
