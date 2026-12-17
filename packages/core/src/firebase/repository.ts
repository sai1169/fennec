import { getApps, initializeApp, type FirebaseApp } from "firebase/app";
import {
  getAuth,
  GoogleAuthProvider,
  onAuthStateChanged,
  signInWithCredential,
  signInWithEmailAndPassword,
  createUserWithEmailAndPassword,
  signInWithPopup,
  signOut,
  type Auth,
  type User,
} from "firebase/auth";
import {
  collection,
  deleteDoc,
  doc,
  getDocs,
  getDocsFromServer,
  initializeFirestore,
  getFirestore,
  onSnapshot,
  orderBy,
  persistentLocalCache,
  persistentMultipleTabManager,
  query,
  setDoc,
  updateDoc,
  where,
  writeBatch,
  type Firestore,
  type Unsubscribe,
} from "firebase/firestore";
import type {
  CloudAudioChunkDoc,
  FirebaseWebConfig,
  RecordingSession,
  TranscriptSegment,
} from "../types.js";

export interface GoogleCredentialTokens {
  idToken?: string | null;
  accessToken?: string | null;
  email?: string | null;
}

export interface CloudSyncReport {
  uploadedSessions: number;
  uploadedSegments: number;
  cloudSessionCount: number;
  cloudSegmentCount: number;
}

export interface VoiceLogRepository {
  readonly mode: "local" | "firebase";
  upsertSession(session: RecordingSession): Promise<void>;
  deleteSession(sessionId: string): Promise<void>;
  upsertSegment(segment: TranscriptSegment): Promise<void>;
  deleteSegment(sessionId: string, segmentId: string): Promise<void>;
  listSessions(): Promise<RecordingSession[]>;
  listAllSegments(): Promise<TranscriptSegment[]>;
  upsertAudioChunk?(chunk: CloudAudioChunkDoc): Promise<void>;
  listSessionAudioChunks?(sessionId: string): Promise<CloudAudioChunkDoc[]>;
  deleteSessionAudioChunks?(sessionId: string): Promise<void>;
  subscribe(
    onUpdate: (data: { sessions: RecordingSession[]; segments: TranscriptSegment[] }) => void,
    onError?: (err: Error) => void
  ): () => void;
}

const LOCAL_SESSIONS_KEY = "voicelog_sessions_v1";
const LOCAL_SEGMENTS_KEY = "voicelog_segments_v1";
const MAX_EPOCH_MS = 32_503_680_000_000;
const FIRESTORE_BATCH_LIMIT = 350;

function clampString(val: unknown, maxLen: number, fallback = ""): string {
  const s = typeof val === "string" ? val : fallback;
  return s.length <= maxLen ? s : s.slice(0, maxLen);
}

function sanitizeDocId(raw: unknown, prefix: string): string {
  const cleaned = clampString(raw, 128).replace(/\//g, "-").trim();
  return cleaned || `${prefix}-${Date.now()}`;
}

function clampEpoch(val: unknown, fallback = Date.now()): number {
  const n = typeof val === "number" && Number.isFinite(val) ? Math.floor(val) : fallback;
  if (n <= 0) return Math.max(1, fallback);
  return Math.min(n, MAX_EPOCH_MS);
}

function clampNumberRange(val: unknown, min: number, max: number, fallback: number): number {
  const n = typeof val === "number" && Number.isFinite(val) ? val : fallback;
  return Math.min(max, Math.max(min, n));
}

function clampStringList(list: unknown, maxItems: number, maxTotalChars: number): string[] {
  if (!Array.isArray(list)) return [];
  const out: string[] = [];
  let total = 0;
  for (const item of list) {
    if (out.length >= maxItems) break;
    if (typeof item !== "string") continue;
    const remaining = maxTotalChars - total;
    if (remaining <= 0) break;
    const clipped = item.length <= remaining ? item : item.slice(0, remaining);
    out.push(clipped);
    total += clipped.length;
  }
  return out;
}

/**
 * Ensures session documents satisfy all deployed `firestore.rules` constraints before writing,
 * preventing oversized AI summaries/tags or malformed timestamps from aborting a whole sync batch.
 */
export function sanitizeSessionForFirestore(
  session: RecordingSession,
  preserveStartedAt?: number
): RecordingSession {
  const safeStartedAt = clampEpoch(preserveStartedAt ?? session.startedAt);
  const clean: RecordingSession = {
    id: clampString(session.id, 128).replace(/\//g, "-") || `sess-${safeStartedAt}`,
    title: clampString(session.title.trim() || "Untitled Meeting", 200),
    mode:
      session.mode === "meeting" || session.mode === "lifelog" || session.mode === "dictation"
        ? session.mode
        : "meeting",
    device:
      session.device === "macos" ||
      session.device === "windows" ||
      session.device === "android" ||
      session.device === "web"
        ? session.device
        : "web",
    status: session.status === "recording" ? "recording" : "completed",
    startedAt: safeStartedAt,
    endedAt: session.endedAt === null ? null : clampEpoch(session.endedAt, safeStartedAt),
    durationSec: clampNumberRange(session.durationSec, 0, 864000, 0),
    segmentCount: clampNumberRange(Math.floor(session.segmentCount ?? 0), 0, 100000, 0),
    tags: clampStringList(session.tags, 20, 2000),
    updatedAt: clampEpoch(session.updatedAt, safeStartedAt),
  };

  if (typeof session.audioStored === "boolean") {
    clean.audioStored = session.audioStored;
  }

  if (typeof session.notes === "string") {
    clean.notes = clampString(session.notes, 20000);
  }

  if (Array.isArray(session.speakerRoster)) {
    clean.speakerRoster = session.speakerRoster.slice(0, 40).map((r) => ({
      label: clampString(r.label || "Speaker", 80),
      ...(typeof r.notes === "string" && r.notes.length > 0
        ? { notes: clampString(r.notes, 400) }
        : {}),
    }));
  }

  if (session.speakerMap && typeof session.speakerMap === "object") {
    const entries: Array<[string, string]> = [];
    let keyBudget = 4000;
    let valBudget = 4000;
    for (const [k, v] of Object.entries(session.speakerMap)) {
      if (entries.length >= 40) break;
      if (typeof v !== "string") continue;
      if (k.length > keyBudget || v.length > valBudget) continue;
      entries.push([k, v]);
      keyBudget -= k.length;
      valBudget -= v.length;
    }
    clean.speakerMap = Object.fromEntries(entries);
  }

  if (session.summary && typeof session.summary === "object") {
    clean.summary = {
      overview: clampString(session.summary.overview ?? "", 8000),
      keyPoints: clampStringList(session.summary.keyPoints, 50, 20000),
      actionItems: Array.isArray(session.summary.actionItems)
        ? session.summary.actionItems.slice(0, 100)
        : [],
      generatedAt: clampEpoch(session.summary.generatedAt, clean.updatedAt),
      ...(Array.isArray(session.summary.speakers)
        ? { speakers: session.summary.speakers.slice(0, 40) }
        : {}),
      ...(Array.isArray(session.summary.topics)
        ? { topics: session.summary.topics.slice(0, 40) }
        : {}),
      ...(Array.isArray(session.summary.decisions)
        ? { decisions: clampStringList(session.summary.decisions, 50, 10000) }
        : {}),
    };
  }

  return stripUndefined(clean);
}

/**
 * Ensures segment documents conform strictly to `firestore.rules` validators.
 */
export function sanitizeSegmentForFirestore(
  segment: TranscriptSegment,
  preserveCreatedAt?: number
): TranscriptSegment {
  const safeRecordedAt = clampEpoch(segment.recordedAt);
  const safeStart = clampNumberRange(segment.startOffsetSec, 0, 864000, 0);
  const safeEnd = Math.max(safeStart, clampNumberRange(segment.endOffsetSec, 0, 864000, safeStart));
  const clean: TranscriptSegment = {
    id: clampString(segment.id, 128).replace(/\//g, "-") || `seg-${safeRecordedAt}`,
    sessionId: clampString(segment.sessionId, 128).replace(/\//g, "-"),
    chunkIndex: clampNumberRange(Math.floor(segment.chunkIndex ?? 0), 0, 100000, 0),
    recordedAt: safeRecordedAt,
    startOffsetSec: safeStart,
    endOffsetSec: safeEnd,
    speaker:
      segment.speaker === "me" || segment.speaker === "others" || segment.speaker === "mixed"
        ? segment.speaker
        : "mixed",
    text: clampString(segment.text ?? "", 20000),
    provider:
      segment.provider === "gemini" ||
      segment.provider === "groq" ||
      segment.provider === "local_whisper"
        ? segment.provider
        : "gemini",
    scriptMode:
      segment.scriptMode === "romanized" ||
      segment.scriptMode === "translate_en" ||
      segment.scriptMode === "native"
        ? segment.scriptMode
        : "romanized",
    createdAt: clampEpoch(preserveCreatedAt ?? segment.createdAt, safeRecordedAt),
  };

  if (typeof segment.speakerLabel === "string") {
    clean.speakerLabel = clampString(segment.speakerLabel, 80);
  }

  if (Array.isArray(segment.words) && segment.words.length > 0) {
    const validWords = segment.words
      .slice(0, 400)
      .filter((item) => item && typeof item.w === "string" && item.w.trim().length > 0)
      .map((item) => {
        const s = clampNumberRange(item.s, 0, 864000, safeStart);
        const e = Math.max(s, clampNumberRange(item.e, 0, 864000, s));
        return { w: clampString(item.w.trim(), 80), s, e };
      });
    if (validWords.length > 0) {
      clean.words = validWords;
    }
  }

  return stripUndefined(clean);
}

/**
 * Parses a Firebase web configuration from JSON, a Firebase Console JS snippet
 * (`const firebaseConfig = { ... };`), or a Fennec pairing link (`fennec-sync://...`).
 */
export function parseFirebaseConfigInput(rawInput: string): FirebaseWebConfig {
  const trimmed = rawInput.trim();
  if (!trimmed) {
    throw new Error("Paste your Firebase config JSON or Fennec sync code first.");
  }

  let candidate = trimmed;
  if (trimmed.startsWith("fennec-sync://")) {
    const encoded = trimmed.slice("fennec-sync://".length).trim();
    const binary =
      typeof atob === "function"
        ? atob(encoded)
        : Buffer.from(encoded, "base64").toString("utf8");
    const decoded = decodeURIComponent(escape(binary));
    candidate = decoded;
  }

  const normalized = candidate
    .replace(/^\s*\/\/.*$/gm, "")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*(?:export\s+)?const\s+\w+\s*=\s*/, "")
    .replace(/;\s*$/, "")
    .replace(/,\s*([}\]])/g, "$1")
    .replace(/([{,]\s*)([a-zA-Z0-9_]+)\s*:/g, '$1"$2":')
    .replace(/'/g, '"');

  const parsed = JSON.parse(normalized) as Partial<FirebaseWebConfig>;
  if (!parsed.apiKey || !parsed.projectId || !parsed.authDomain || !parsed.appId) {
    throw new Error("Config must include apiKey, authDomain, projectId, and appId.");
  }
  return {
    apiKey: String(parsed.apiKey).trim(),
    authDomain: String(parsed.authDomain).trim(),
    projectId: String(parsed.projectId).trim(),
    storageBucket: parsed.storageBucket ? String(parsed.storageBucket).trim() : undefined,
    messagingSenderId: parsed.messagingSenderId
      ? String(parsed.messagingSenderId).trim()
      : undefined,
    appId: String(parsed.appId).trim(),
  };
}

/**
 * Encodes a Firebase project's public web config into a compact copyable setup string
 * so linking a second device (e.g. Mac -> Android phone) takes one paste.
 */
export function encodeSyncSetupCode(config: FirebaseWebConfig): string {
  const json = JSON.stringify(stripUndefined(config));
  const utf8 = unescape(encodeURIComponent(json));
  const b64 =
    typeof btoa === "function" ? btoa(utf8) : Buffer.from(json, "utf8").toString("base64");
  return `fennec-sync://${b64}`;
}

/**
 * Local-first repository using browser/Tauri localStorage so users can record,
 * transcribe, search, summarize, and export immediately before linking Firebase.
 */
export class LocalVoiceLogRepository implements VoiceLogRepository {
  readonly mode = "local" as const;
  private listeners = new Set<
    (data: { sessions: RecordingSession[]; segments: TranscriptSegment[] }) => void
  >();

  private readJson<T>(key: string, fallback: T): T {
    if (typeof localStorage === "undefined") return fallback;
    try {
      const raw = localStorage.getItem(key);
      return raw ? (JSON.parse(raw) as T) : fallback;
    } catch {
      return fallback;
    }
  }

  private writeJson<T>(key: string, value: T): boolean {
    if (typeof localStorage === "undefined") return false;
    try {
      localStorage.setItem(key, JSON.stringify(value));
      return true;
    } catch {
      // Handle QuotaExceededError gracefully when offline local cache exceeds 5MB
      return false;
    }
  }

  private notify(): void {
    const sessions = this.readJson<RecordingSession[]>(LOCAL_SESSIONS_KEY, []).sort(
      (a, b) => b.startedAt - a.startedAt
    );
    const segments = this.readJson<TranscriptSegment[]>(LOCAL_SEGMENTS_KEY, []).sort(
      (a, b) => a.recordedAt - b.recordedAt
    );
    for (const listener of this.listeners) {
      listener({ sessions, segments });
    }
  }

  async listSessions(): Promise<RecordingSession[]> {
    return this.readJson<RecordingSession[]>(LOCAL_SESSIONS_KEY, []).sort(
      (a, b) => b.startedAt - a.startedAt
    );
  }

  async listAllSegments(): Promise<TranscriptSegment[]> {
    return this.readJson<TranscriptSegment[]>(LOCAL_SEGMENTS_KEY, []).sort(
      (a, b) => a.recordedAt - b.recordedAt
    );
  }

  async upsertSession(session: RecordingSession): Promise<void> {
    const existing = await this.listSessions();
    const next = existing.filter((s) => s.id !== session.id);
    next.push(session);
    this.writeJson(LOCAL_SESSIONS_KEY, next);
    this.notify();
  }

  async deleteSession(sessionId: string): Promise<void> {
    const sessions = (await this.listSessions()).filter((s) => s.id !== sessionId);
    const segments = (await this.listAllSegments()).filter((seg) => seg.sessionId !== sessionId);
    this.writeJson(LOCAL_SESSIONS_KEY, sessions);
    this.writeJson(LOCAL_SEGMENTS_KEY, segments);
    this.notify();
  }

  async upsertSegment(segment: TranscriptSegment): Promise<void> {
    const segments = await this.listAllSegments();
    const next = segments.filter((s) => s.id !== segment.id);
    next.push(segment);
    this.writeJson(LOCAL_SEGMENTS_KEY, next);
    this.notify();
  }

  async deleteSegment(_sessionId: string, segmentId: string): Promise<void> {
    const segments = (await this.listAllSegments()).filter((s) => s.id !== segmentId);
    this.writeJson(LOCAL_SEGMENTS_KEY, segments);
    this.notify();
  }

  /**
   * Single-pass batch mirror used by Cloud Firestore snapshots so 800+ segments
   * write once to localStorage instead of O(n^2) per-segment re-serialization.
   */
  async mergeFromCloud(
    cloudSessions: RecordingSession[],
    cloudSegments: TranscriptSegment[]
  ): Promise<void> {
    if (cloudSessions.length === 0 && cloudSegments.length === 0) return;

    const existingSessions = await this.listSessions();
    const sessMap = new Map<string, RecordingSession>();
    for (const s of existingSessions) sessMap.set(s.id, s);
    for (const s of cloudSessions) {
      const local = sessMap.get(s.id);
      if (!local || s.updatedAt >= local.updatedAt || (s.summary && !local.summary)) {
        sessMap.set(s.id, s);
      }
    }

    const existingSegs = await this.listAllSegments();
    const segMap = new Map<string, TranscriptSegment>();
    for (const seg of existingSegs) segMap.set(seg.id, seg);
    for (const seg of cloudSegments) {
      segMap.set(seg.id, seg);
    }

    this.writeJson(LOCAL_SESSIONS_KEY, Array.from(sessMap.values()));
    this.writeJson(LOCAL_SEGMENTS_KEY, Array.from(segMap.values()));
  }

  subscribe(
    onUpdate: (data: { sessions: RecordingSession[]; segments: TranscriptSegment[] }) => void,
    _onError?: (err: Error) => void
  ): () => void {
    this.listeners.add(onUpdate);
    this.notify();
    return () => {
      this.listeners.delete(onUpdate);
    };
  }
}

export interface FirebaseHandles {
  app: FirebaseApp;
  auth: Auth;
  db: Firestore;
}

export function initFirebaseClient(config: FirebaseWebConfig): FirebaseHandles {
  const existing = getApps().find((a) => a.name === "voicelog");
  const app = existing ?? initializeApp(config, "voicelog");
  const auth = getAuth(app);

  let db: Firestore;
  try {
    db = initializeFirestore(app, {
      localCache: persistentLocalCache({
        tabManager: persistentMultipleTabManager(),
      }),
    });
  } catch {
    db = getFirestore(app);
  }

  return { app, auth, db };
}

export async function signInWithGooglePopup(auth: Auth): Promise<User> {
  const provider = new GoogleAuthProvider();
  const res = await signInWithPopup(auth, provider);
  return res.user;
}

export async function signInWithGoogleCredentialTokens(
  auth: Auth,
  tokens: GoogleCredentialTokens
): Promise<User> {
  const idToken = tokens.idToken ?? undefined;
  const accessToken = tokens.accessToken ?? undefined;
  if (!idToken && !accessToken) {
    throw new Error("No Google OAuth token was returned from the browser sign-in flow.");
  }
  const cred = GoogleAuthProvider.credential(idToken ?? null, accessToken ?? null);
  const res = await signInWithCredential(auth, cred);
  return res.user;
}

export async function signInWithEmail(auth: Auth, email: string, password: string): Promise<User> {
  const res = await signInWithEmailAndPassword(auth, email, password);
  return res.user;
}

export async function signUpWithEmail(auth: Auth, email: string, password: string): Promise<User> {
  const res = await createUserWithEmailAndPassword(auth, email, password);
  return res.user;
}

export async function signOutFirebase(auth: Auth): Promise<void> {
  await signOut(auth);
}

export function watchAuthUser(auth: Auth, cb: (user: User | null) => void): Unsubscribe {
  return onAuthStateChanged(auth, cb);
}

/**
 * Merges local + cloud lists so signed-in UI shows both already-synced cloud sessions
 * and locally recorded sessions before or during batch reconciliation.
 */
export function mergeSessionLists(
  localSessions: RecordingSession[],
  cloudSessions: RecordingSession[]
): RecordingSession[] {
  const map = new Map<string, RecordingSession>();
  for (const s of localSessions) map.set(s.id, s);
  for (const s of cloudSessions) {
    const existing = map.get(s.id);
    if (
      !existing ||
      s.updatedAt >= existing.updatedAt ||
      (s.summary && !existing.summary) ||
      s.segmentCount > existing.segmentCount
    ) {
      map.set(s.id, s);
    }
  }
  return Array.from(map.values()).sort((a, b) => b.startedAt - a.startedAt);
}

export function mergeSegmentLists(
  localSegments: TranscriptSegment[],
  cloudSegments: TranscriptSegment[]
): TranscriptSegment[] {
  const map = new Map<string, TranscriptSegment>();
  for (const seg of localSegments) map.set(seg.id, seg);
  for (const seg of cloudSegments) map.set(seg.id, seg);
  return Array.from(map.values()).sort((a, b) => a.recordedAt - b.recordedAt);
}

/**
 * Cloud Firestore Spark-tier repository with built-in offline persistence and batch sync.
 * Layout:
 *   users/{uid}/sessions/{sessionId}
 *   users/{uid}/segments/{segmentId}  (flat user-scoped collection for fast 1-query full lifelog sync & search)
 */
export class FirestoreVoiceLogRepository implements VoiceLogRepository {
  readonly mode = "firebase" as const;

  constructor(
    private readonly db: Firestore,
    private readonly uid: string
  ) {}

  private sessionsCol() {
    return collection(this.db, "users", this.uid, "sessions");
  }

  private segmentsCol() {
    return collection(this.db, "users", this.uid, "segments");
  }

  private audioChunksCol() {
    return collection(this.db, "users", this.uid, "audioChunks");
  }

  async upsertAudioChunk(chunk: CloudAudioChunkDoc): Promise<void> {
    const clean = sanitizeAudioChunkForFirestore(chunk);
    if (!clean) return;
    await setDoc(doc(this.audioChunksCol(), clean.id), clean, { merge: true });
  }

  async listSessionAudioChunks(sessionId: string): Promise<CloudAudioChunkDoc[]> {
    const cleanSessId = sanitizeDocId(sessionId, "sess");
    const q = query(this.audioChunksCol(), where("sessionId", "==", cleanSessId));
    const snap = await getDocsFromServer(q).catch(() => getDocs(q));
    return snap.docs
      .map((d) => d.data() as CloudAudioChunkDoc)
      .sort((a, b) => a.startOffsetSec - b.startOffsetSec || a.chunkIndex - b.chunkIndex);
  }

  async deleteSessionAudioChunks(sessionId: string): Promise<void> {
    const chunks = await this.listSessionAudioChunks(sessionId).catch(() => []);
    for (let i = 0; i < chunks.length; i += FIRESTORE_BATCH_LIMIT) {
      const slice = chunks.slice(i, i + FIRESTORE_BATCH_LIMIT);
      const batch = writeBatch(this.db);
      for (const ch of slice) {
        batch.delete(doc(this.audioChunksCol(), ch.id));
      }
      await batch.commit();
    }
  }

  async upsertSession(session: RecordingSession): Promise<void> {
    const clean = sanitizeSessionForFirestore(session);
    await setDoc(doc(this.sessionsCol(), clean.id), clean, { merge: true });
  }

  async deleteSession(sessionId: string): Promise<void> {
    const allSegs = await this.listAllSegments();
    const toDelete = allSegs.filter((s) => s.sessionId === sessionId);
    const batchOps: Array<() => Promise<void>> = [];
    const chunkedIds = toDelete.map((s) => s.id);

    for (let i = 0; i < chunkedIds.length; i += FIRESTORE_BATCH_LIMIT) {
      const slice = chunkedIds.slice(i, i + FIRESTORE_BATCH_LIMIT);
      batchOps.push(async () => {
        const batch = writeBatch(this.db);
        for (const id of slice) {
          batch.delete(doc(this.segmentsCol(), id));
        }
        await batch.commit();
      });
    }
    for (const run of batchOps) await run();
    await this.deleteSessionAudioChunks(sessionId).catch(() => {});
    await deleteDoc(doc(this.sessionsCol(), sessionId));
  }

  async upsertSegment(segment: TranscriptSegment): Promise<void> {
    const clean = sanitizeSegmentForFirestore(segment);
    await setDoc(doc(this.segmentsCol(), clean.id), clean, { merge: true });
    await updateDoc(doc(this.sessionsCol(), clean.sessionId), {
      updatedAt: Date.now(),
    }).catch(() => {
      // Session doc may not exist yet if created concurrently
    });
  }

  async deleteSegment(_sessionId: string, segmentId: string): Promise<void> {
    await deleteDoc(doc(this.segmentsCol(), segmentId));
  }

  async listSessions(): Promise<RecordingSession[]> {
    const q = query(this.sessionsCol(), orderBy("startedAt", "desc"));
    const snap = await getDocsFromServer(q).catch(() => getDocs(q));
    return snap.docs.map((d) => d.data() as RecordingSession);
  }

  async listAllSegments(): Promise<TranscriptSegment[]> {
    const q = query(this.segmentsCol(), orderBy("recordedAt", "asc"));
    const snap = await getDocsFromServer(q).catch(() => getDocs(q));
    return snap.docs.map((d) => d.data() as TranscriptSegment);
  }

  /**
   * Batch-reconciles local sessions and segments into Cloud Firestore in chunks of 350 docs.
   * Checks live server state first (falling back offline) and updates BOTH missing sessions and
   * existing sessions whose local metadata/summary/segmentCount is newer, while preserving immutable fields.
   */
  async syncFromLocal(
    localSessions: RecordingSession[],
    localSegments: TranscriptSegment[]
  ): Promise<CloudSyncReport> {
    const [cloudSessions, cloudSegments] = await Promise.all([
      this.listSessions(),
      this.listAllSegments(),
    ]);

    const cloudSessMap = new Map<string, RecordingSession>();
    for (const s of cloudSessions) cloudSessMap.set(s.id, s);

    const cloudSegMap = new Map<string, TranscriptSegment>();
    for (const seg of cloudSegments) cloudSegMap.set(seg.id, seg);

    const pendingWrites: Array<
      | { kind: "session"; data: RecordingSession }
      | { kind: "segment"; data: TranscriptSegment }
    > = [];

    let uploadedSessions = 0;
    let uploadedSegments = 0;

    for (const localSess of localSessions) {
      const cloudSess = cloudSessMap.get(localSess.id);
      const needsUpload =
        !cloudSess ||
        localSess.updatedAt > cloudSess.updatedAt ||
        (Boolean(localSess.summary) && !cloudSess.summary) ||
        (localSess.status === "completed" && cloudSess.status === "recording") ||
        (localSess.speakerRoster?.length ?? 0) > (cloudSess.speakerRoster?.length ?? 0) ||
        localSess.segmentCount > cloudSess.segmentCount;

      if (needsUpload) {
        const sanitized = sanitizeSessionForFirestore(localSess, cloudSess?.startedAt);
        pendingWrites.push({ kind: "session", data: sanitized });
        uploadedSessions += 1;
      }
    }

    for (const localSeg of localSegments) {
      const cloudSeg = cloudSegMap.get(localSeg.id);
      const needsUpload =
        !cloudSeg ||
        localSeg.text !== cloudSeg.text ||
        (localSeg.speakerLabel ?? "") !== (cloudSeg.speakerLabel ?? "");

      if (needsUpload) {
        const sanitized = sanitizeSegmentForFirestore(localSeg, cloudSeg?.createdAt);
        pendingWrites.push({ kind: "segment", data: sanitized });
        uploadedSegments += 1;
      }
    }

    for (let i = 0; i < pendingWrites.length; i += FIRESTORE_BATCH_LIMIT) {
      const chunk = pendingWrites.slice(i, i + FIRESTORE_BATCH_LIMIT);
      const batch = writeBatch(this.db);
      for (const item of chunk) {
        if (item.kind === "session") {
          batch.set(doc(this.sessionsCol(), item.data.id), item.data, { merge: true });
        } else {
          batch.set(doc(this.segmentsCol(), item.data.id), item.data, { merge: true });
        }
      }
      await batch.commit();
    }

    return {
      uploadedSessions,
      uploadedSegments,
      cloudSessionCount: new Set([...cloudSessMap.keys(), ...localSessions.map((s) => s.id)]).size,
      cloudSegmentCount: new Set([...cloudSegMap.keys(), ...localSegments.map((s) => s.id)]).size,
    };
  }

  subscribe(
    onUpdate: (data: { sessions: RecordingSession[]; segments: TranscriptSegment[] }) => void,
    onError?: (err: Error) => void
  ): () => void {
    let sessions: RecordingSession[] = [];
    let segments: TranscriptSegment[] = [];

    const emit = () => onUpdate({ sessions, segments });

    const unsubSessions = onSnapshot(
      query(this.sessionsCol(), orderBy("startedAt", "desc")),
      (snap) => {
        sessions = snap.docs.map((d) => d.data() as RecordingSession);
        emit();
      },
      (err) => {
        onError?.(err);
      }
    );

    const unsubSegments = onSnapshot(
      query(this.segmentsCol(), orderBy("recordedAt", "asc")),
      (snap) => {
        segments = snap.docs.map((d) => d.data() as TranscriptSegment);
        emit();
      },
      (err) => {
        onError?.(err);
      }
    );

    return () => {
      unsubSessions();
      unsubSegments();
    };
  }
}

const ALLOWED_AUDIO_MIMES = new Set([
  "audio/mp4",
  "audio/wav",
  "audio/webm",
  "audio/ogg",
  "audio/mpeg",
]);

export function sanitizeAudioChunkForFirestore(
  chunk: CloudAudioChunkDoc
): CloudAudioChunkDoc | null {
  if (!chunk.audioBase64 || chunk.audioBase64.length === 0 || chunk.audioBase64.length > 900_000) {
    return null;
  }
  const sizeBytes = Math.floor(clampNumberRange(chunk.sizeBytes, 1, 700_000, 1));
  const baseMime = chunk.mimeType.split(";")[0].trim().toLowerCase();
  const safeMime = (
    ALLOWED_AUDIO_MIMES.has(baseMime) ? baseMime : "audio/wav"
  ) as CloudAudioChunkDoc["mimeType"];
  const startOffsetSec = clampNumberRange(chunk.startOffsetSec, 0, 864_000, 0);
  const endOffsetSec = Math.max(
    startOffsetSec,
    clampNumberRange(chunk.endOffsetSec, startOffsetSec, 864_000, startOffsetSec)
  );
  const channel =
    chunk.channel === "me" || chunk.channel === "others" || chunk.channel === "mixed"
      ? chunk.channel
      : "mixed";
  return {
    id: sanitizeDocId(chunk.id, "aud"),
    sessionId: sanitizeDocId(chunk.sessionId, "sess"),
    chunkIndex: Math.floor(clampNumberRange(chunk.chunkIndex, 0, 100_000, 0)),
    channel,
    startOffsetSec,
    endOffsetSec,
    mimeType: safeMime,
    audioBase64: chunk.audioBase64,
    sizeBytes,
    createdAt: clampEpoch(chunk.createdAt, Date.now()),
  };
}

function stripUndefined<T>(obj: T): T {
  return JSON.parse(JSON.stringify(obj)) as T;
}
