export type AgentId = "antigravity" | "claude" | "codex";

export interface AgentCapabilities {
  /** Whether the agent can natively ingest raw audio files in headless mode. */
  audio: boolean;
  image?: boolean;
  video?: boolean;
  /** Whether the agent supports structured file read/write tools inside the vault. */
  vaultTools: boolean;
}

export interface AgentDescriptor {
  id: AgentId;
  displayName: string;
  capabilities: AgentCapabilities;
  available: boolean;
  reason?: string;
}

export interface AudioAttachment {
  /** Relative path in vault (when stored in inbox) or filename. */
  fileName: string;
  mimeType: string;
  /** Base64-encoded audio data for direct HTTP transfer to local worker. */
  base64?: string;
  /** Relative path inside vault if already persisted on disk. */
  vaultPath?: string;
}

export type CaptureSource = "text" | "voice" | "file";
export type SourceFileKind = "text" | "audio" | "image" | "video";

export interface CaptureFile {
  fileName: string;
  mimeType?: string;
  base64?: string;
  vaultPath?: string;
}

export interface CaptureRequest {
  id: string;
  createdAt: string;
  source: CaptureSource;
  /** Text input from the user (optional when source is "voice"). */
  text?: string;
  /** Optional audio payload (only accepted when active agent has capabilities.audio === true). */
  audio?: AudioAttachment;
  file?: CaptureFile;
  retainAudio?: boolean;
  deferCommentary?: boolean;
  /** Preferred agent override; falls back to worker default. */
  agent?: AgentId;
  /** Optional clarification answer when continuing a previous needs_clarification turn. */
  clarificationAnswer?: string;
  /** When true, instructs the agent to keep all notes in English and translate all input text to English. */
  translateToEnglish?: boolean;
  /** Device identifier for audit trail and conflict attribution. */
  deviceId: string;
}

export interface SecretaryNoteDraft {
  path: string;
  mode: "create" | "append";
  markdown: string;
  topic?: boolean;
  rawExcerpt?: string;
}

export type AgentOutcome =
  | {
      status: "done";
      summary: string;
      createdFiles: string[];
      modifiedFiles: string[];
      noteDrafts?: SecretaryNoteDraft[];
      transcript?: string;
      example?: string;
      topicFiles?: string[];
      commentary?: Array<{ note: number; text: string }>;
      organization?: Array<{ note: number; links: number[] }>;
      tagsUsed?: string[];
      linkedNotes?: string[];
    }
  | {
      status: "needs_clarification";
      question: string;
      options?: string[];
      context?: string;
      draftPath?: string;
    }
  | {
      status: "error";
      message: string;
      timedOut?: boolean;
      /** True for permanent client/validation errors that should not be queued for retry. */
      permanent?: boolean;
    };

export interface CaptureActivity {
  id: string;
  createdAt: string;
  title: string;
  agent?: AgentId;
  state: "queued" | "processing" | "done" | "needs_clarification" | "error" | "timed_out";
  startedAt?: string;
  detail?: string;
  attemptCount?: number;
  nextRetryAt?: string;
  timings?: {
    uploadMs?: number;
    queueMs?: number;
    agentMs?: number;
  };
  commentary?: "queued" | "processing" | "done" | "omitted" | "error";
}

export interface WorkerQueueResponse {
  captures: CaptureActivity[];
  syncing: boolean;
}

export interface MergeRequest {
  id: string;
  /** Relative path of the conflicted Markdown file inside the vault. */
  filePath: string;
  /** Last synced common ancestor content, if available. */
  baseContent?: string;
  /** Local version content. */
  localContent: string;
  /** Remote version content from cloud storage. */
  remoteContent: string;
  /** Preferred agent override. */
  agent?: AgentId;
  /** Optional clarification answer if retrying after needs_clarification. */
  clarificationAnswer?: string;
}

export type MergeOutcome =
  | {
      status: "merged";
      mergedContent: string;
      summary: string;
    }
  | {
      status: "needs_clarification";
      question: string;
      options?: string[];
      context?: string;
    }
  | {
      status: "error";
      message: string;
    };

/** Stored inside `.obs-companion/inbox/<id>.json` when local worker is unreachable. */
export interface InboxItem {
  version: 1 | 2;
  id: string;
  createdAt: string;
  deviceId: string;
  source: CaptureSource;
  text?: string;
  /** Relative vault path to the audio blob inside `.obs-companion/inbox/`. */
  audioVaultPath?: string;
  audioMimeType?: string;
  file?: CaptureFile;
  retainAudio?: boolean;
  deferCommentary?: boolean;
  preferredAgent?: AgentId;
  translateToEnglish?: boolean;
}

/** Stored inside `.obs-companion/conflicts/<id>.json` when conflict occurs without local worker. */
export interface DeferredConflictPackage {
  version: 1;
  id: string;
  createdAt: string;
  deviceId: string;
  filePath: string;
  baseContent?: string;
  localContent: string;
  remoteContent: string;
  localBackupPath: string;
  remoteBackupPath: string;
}

export interface WorkerHealthResponse {
  ok: true;
  version: string;
  activeAgent: AgentId;
  agents: AgentDescriptor[];
  vaultPath: string;
  syncEnabled: boolean;
  fileCapture?: true;
}

export interface GoogleDriveCredentials {
  clientId: string;
  clientSecret?: string;
  refreshToken: string;
  accessToken?: string;
  accessTokenExpiresAt?: number;
  /** Root folder name in Google Drive (e.g. "ObsCompanion"). */
  rootFolderName: string;
  /** Vault subfolder name inside rootFolderName. */
  vaultFolderName: string;
  /** Cached Drive folder ID for the vault folder. */
  vaultFolderId?: string;
}

export const OBS_COMPANION_DIR = ".obs-companion";
export const INBOX_DIR = `${OBS_COMPANION_DIR}/inbox`;
export const CAPTURE_RECEIPTS_DIR = `${OBS_COMPANION_DIR}/capture-receipts`;
export const CONFLICTS_DIR = `${OBS_COMPANION_DIR}/conflicts`;
export const BACKUPS_DIR = `${OBS_COMPANION_DIR}/backups`;
export const BASE_CACHE_DIR = `${OBS_COMPANION_DIR}/base-cache`;
export const COMMENTARY_DIR = `${OBS_COMPANION_DIR}/commentary`;
export const AGENT_ATTEMPTS_DIR = `${OBS_COMPANION_DIR}/agent-attempts`;
export const CAPTURE_SOURCES_DIR = "ObsCompanion Sources";
export const NEEDS_REVIEW_DIR = "_needs_review";
export const SYNC_STATE_PATH = `${OBS_COMPANION_DIR}/sync-state.json`;
export const OMALAUNCHER_STATE_PATH = `${OBS_COMPANION_DIR}/omalauncher-state.json`;
export const ANDROID_DELETIONS_PATH = `${OBS_COMPANION_DIR}/android-deletions.json`;
export const SECRETARY_RULES_FILE = "SECRETARY.md";
