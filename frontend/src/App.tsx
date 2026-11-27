import {
  Archive,
  Check,
  ChevronDown,
  Download,
  FileDown,
  ListMusic,
  Loader2,
  Moon,
  Music2,
  Pause,
  Play,
  Plus,
  RefreshCcw,
  Search,
  Sun,
  Trash2,
  Video,
  WifiOff,
  X,
} from "lucide-react";
import {
  FormEvent,
  KeyboardEvent,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import {
  API_BASE_URL,
  ApiError,
  checkBackendHealth,
  extractStream,
  getMetadata,
  getPlaylist,
  searchVideos,
} from "./api";
import {
  audioFormatChoice,
  formatBytes,
  toBackendFormatId,
  videoFormatChoice,
} from "./download";
import type {
  DiagnosticItem,
  DownloadChoice,
  ExtractStreamResponse,
  Metadata,
  PlaylistInfo,
  SearchItem,
} from "./types";
import { createTranscoder, type Transcoder } from "./transcoder";
import { deleteFiles, loadFiles, pruneFiles, saveFile, storageUsage, type StorageUsage } from "./fileStore";
import { fetchInChunks } from "./rangedFetch";
import { MAX_RECONNECTS, NetworkLostError, retryNow, withReconnect } from "./reconnect";
import { MAX_JOB_ATTEMPTS, isRetryable, retryDelayMs } from "./retry";
import { buildMp3Tags, listThumbFor } from "./tags";
import {
  APP_NAME,
  clearSummary,
  describeSource,
  storageFullMessage,
  tabTitle,
  truncationNotice,
} from "./ui";
import {
  QUALITY_STORAGE_KEY,
  TIERS,
  choiceFor,
  isOpusChoice,
  jobKey,
  parseSavedPreference,
  presetKey,
  tierInfo,
  type QualityPreference,
  type Tier,
} from "./tiers";
import { buildZip, planZipParts, uniqueNames } from "./zip";
import { formatDuration, isPlaylistUrl, safeFilename } from "./utils";

type ProgressPhase =
  | "metadata"
  | "init"
  | "download"
  | "write"
  | "transcode"
  | "package"
  | "fallback"
  | "done";
type JobStatus =
  | "queued"
  | "preparing"
  | "processing"
  | "fallback"
  | "done"
  | "cancelled"
  | "error";
type WarmStatus = "idle" | "warming" | "ready" | "error";

type ZipBatch = {
  title: string;
  status: "waiting" | "building" | "ready" | "error";
  url?: string;
  filename?: string;
  /** Set when the playlist is over 4 GB and was split into several archives. */
  parts?: ZipPart[];
  count?: number;
  size?: number;
  error?: string;
};

type ZipPart = { url: string; filename: string; size: number };

type CartJob = {
  id: string;
  video: SearchItem;
  choice: DownloadChoice;
  status: JobStatus;
  stage: string;
  detail: string;
  phase: ProgressPhase;
  progress: number;
  useOriginal?: boolean;
  /** Shown under a finished job, e.g. why it fell back to the original file. */
  note?: string;
  /** "03 - " style prefix for playlist items so files sort in playlist order. */
  filePrefix?: string;
  playlistTitle?: string;
  /** Position in the playlist (1-based) and its size, written as the ID3 track number. */
  trackNumber?: number;
  trackTotal?: number;
  /** Source stream as delivered by YouTube, e.g. "Opus 152 kbps · 48 kHz". */
  source?: string;
  /** 1-based attempt number; transient failures are retried automatically. */
  attempts?: number;
  /** Earliest time (ms) a job queued for an automatic retry may start again. */
  retryAt?: number;
  /** Jobs added together from one playlist share a batch; zipBatch => one ZIP at the end. */
  batchId?: string;
  zipBatch?: boolean;
  startedAt?: number;
  updatedAt?: number;
  filename?: string;
  downloadUrl?: string;
  error?: string;
};

type WorkerMessage =
  | { type: "READY" }
  | {
      type: "PROGRESS";
      progress: number;
      stage?: string;
      phase?: ProgressPhase;
      detail?: string;
      reconnect?: { attempt: number; delayMs: number };
    }
  | { type: "DONE"; buffer: ArrayBuffer; mimeType: string; extension: string }
  | { type: "ERROR"; error: string; networkLost?: boolean };

const audioChoices: DownloadChoice[] = [
  // Default: YouTube's best stream kept as-is (no second lossy encode).
  { mediaType: "audio", keepCodec: true, label: "Chất lượng gốc (không nén lại)" },
  // Same idea for players without Opus (Sony Walkman, Apple Music): YouTube's AAC as-is.
  { mediaType: "audio", keepCodec: true, codec: "aac", label: "Gốc AAC .m4a (Walkman, Apple)" },
  { mediaType: "audio", bitrate: "320k" },
  { mediaType: "audio", bitrate: "256k" },
  { mediaType: "audio", bitrate: "128k" },
  { mediaType: "audio", bitrate: "64k" },
];

const videoChoices: DownloadChoice[] = [
  { mediaType: "video", resolution: "1080p" },
  { mediaType: "video", resolution: "720p" },
  { mediaType: "video", resolution: "480p" },
  { mediaType: "video", resolution: "360p" },
];

const CORS_PROXY_URL =
  import.meta.env.VITE_CORS_PROXY_URL ?? "http://127.0.0.1:8787";
const JOB_STORAGE_KEY = "pb-media-fetch-download-jobs";
const ZIP_STORAGE_KEY = "pb-media-fetch-zips";
const INITIAL_SEARCH_LIMIT = 12;
const SEARCH_LIMIT_STEP = 12;
const MAX_SEARCH_LIMIT = 60;
const STREAM_IDLE_TIMEOUT_MS = 30000;
const THEME_STORAGE_KEY = "pb-media-fetch-theme";

type Theme = "light" | "dark";

function loadTheme(): Theme {
  try {
    const saved = window.localStorage.getItem(THEME_STORAGE_KEY);
    if (saved === "light" || saved === "dark") return saved;
  } catch {
    // ignore
  }
  return window.matchMedia?.("(prefers-color-scheme: dark)").matches
    ? "dark"
    : "light";
}
const RATE_LIMIT_RETRIES = 4;
const RATE_LIMIT_BASE_WAIT_MS = 15000;

const presetChoices: DownloadChoice[] = [...audioChoices, ...videoChoices];

function loadQualityPref(): QualityPreference | null {
  try {
    return parseSavedPreference(
      window.localStorage.getItem(QUALITY_STORAGE_KEY),
      presetChoices.map(presetKey),
    );
  } catch {
    return null;
  }
}

function saveQualityPref(pref: QualityPreference) {
  try {
    window.localStorage.setItem(QUALITY_STORAGE_KEY, JSON.stringify(pref));
  } catch {
    // private mode / blocked storage: the choice simply is not remembered
  }
}

export default function App() {
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<SearchItem[]>([]);
  const [jobs, setJobs] = useState<CartJob[]>(() => loadSavedJobs());
  const [manualPick, setManualPick] = useState(false);
  const [theme, setTheme] = useState<Theme>(() => loadTheme());
  const [useOriginalFile, setUseOriginalFile] = useState(false);
  const [fastEncode, setFastEncode] = useState(false);
  const fastEncodeRef = useRef(fastEncode);
  fastEncodeRef.current = fastEncode;
  const [isSearching, setIsSearching] = useState(false);
  const [isLoadingMore, setIsLoadingMore] = useState(false);
  const [searchLimit, setSearchLimit] = useState(INITIAL_SEARCH_LIMIT);
  const [lastSearchQuery, setLastSearchQuery] = useState("");
  const [activeVideo, setActiveVideo] = useState<SearchItem | null>(null);
  const [metadata, setMetadata] = useState<Metadata | null>(null);
  const [selectedChoice, setSelectedChoice] = useState<DownloadChoice>(
    audioChoices[0],
  );
  const [activeTab, setActiveTab] = useState<"audio" | "video">("audio");
  const [concurrency] = useState(() => detectRecommendedWorkers());
  const [queueEnabled, setQueueEnabled] = useState(false);
  const [warmStatus, setWarmStatus] = useState<WarmStatus>("idle");
  const [warmDetail, setWarmDetail] = useState(
    "Bộ chuyển đổi sẽ tự khởi động.",
  );
  const [diagnostics, setDiagnostics] = useState<DiagnosticItem[]>(() =>
    initialDiagnostics(),
  );
  const [isCheckingDiagnostics, setIsCheckingDiagnostics] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The browser refused to keep a finished file (quota): warn once per visit.
  const [storageFull, setStorageFull] = useState(false);
  const storageFullWarnedRef = useRef(false);

  function keepFile(id: string, blob: Blob) {
    void saveFile(id, blob).then((saved) => {
      if (saved || storageFullWarnedRef.current) return;
      storageFullWarnedRef.current = true;
      setStorageFull(true);
    });
  }

  // Neutral one-line info (not an error), e.g. "already in the queue".
  const [notice, setNotice] = useState<string | null>(null);
  const [playlist, setPlaylist] = useState<PlaylistInfo | null>(null);
  const [isAutoPlaylist, setIsAutoPlaylist] = useState(true);
  const [zipPlaylist, setZipPlaylist] = useState(true);
  const [zips, setZips] = useState<Record<string, ZipBatch>>(() => loadSavedZips());
  const zipsRef = useRef<Record<string, ZipBatch>>(zips);
  // Finished files are restored from IndexedDB after a reload; the ZIP step waits for it.
  const [filesRestored, setFilesRestored] = useState(false);
  // Jobs restored from a previous visit wait for the user instead of starting silently.
  const [resumeHint, setResumeHint] = useState(false);
  // First visit (nothing saved): the 3-tier picker replaces the format select.
  const [qualityPref, setQualityPref] = useState<QualityPreference | null>(() => loadQualityPref());
  const [pickerOpen, setPickerOpen] = useState(() => qualityPref === null);
  const [tierNotice, setTierNotice] = useState<string | null>(null);
  const [defaultChoice, setDefaultChoice] = useState<DownloadChoice>(() =>
    choiceFor(qualityPref, presetChoices),
  );

  function applyTier(tier: Tier, close: boolean) {
    // Custom keeps the format already in use; he/basic have a fixed one.
    const pref: QualityPreference =
      tier === "custom" ? { tier, presetKey: presetKey(defaultChoice) } : { tier };
    setQualityPref(pref);
    saveQualityPref(pref);
    setDefaultChoice(choiceFor(pref, presetChoices));
    setTierNotice(null);
    if (tier !== "custom") {
      // Format tweaks belong to "Khác"; the fixed tiers always use the plain preset.
      setManualPick(false);
      setUseOriginalFile(false);
      setFastEncode(false);
    }
    if (close) setPickerOpen(false);
  }

  // Jobs waiting out a lost connection (job id -> try n, next try at). While any
  // job is reconnecting, or the browser is offline, no new job starts.
  const [reconnecting, setReconnecting] = useState<Record<string, { attempt: number; until: number }>>({});
  const reconnectingRef = useRef(reconnecting);
  const [offline, setOffline] = useState(() => navigator.onLine === false);
  const [clock, setClock] = useState(() => Date.now());

  function markReconnecting(id: string, attempt: number, delayMs: number) {
    const now = Date.now();
    const next = { ...reconnectingRef.current, [id]: { attempt, until: now + delayMs } };
    reconnectingRef.current = next;
    setReconnecting(next);
    setClock(now);
  }

  function clearReconnecting(id: string) {
    if (!(id in reconnectingRef.current)) return;
    const next = { ...reconnectingRef.current };
    delete next[id];
    reconnectingRef.current = next;
    setReconnecting(next);
  }

  const jobsRef = useRef<CartJob[]>([]);
  const runningRef = useRef(new Set<string>());
  const queueEnabledRef = useRef(false);
  const preloadWorkerRef = useRef<Transcoder | null>(null);
  const preloadStartedRef = useRef(false);
  const activeWorkersRef = useRef(new Map<string, Transcoder>());
  const activeAbortRef = useRef(new Map<string, AbortController>());
  const cancelResolversRef = useRef(new Map<string, () => void>());
  const cancelledJobsRef = useRef(new Set<string>());
  // Bumped when the component tears down (unmount, StrictMode remount, Vite HMR).
  // Runs started under an older generation stop touching state and refs.
  const runGenRef = useRef(0);

  useEffect(() => {
    jobsRef.current = jobs;
    saveJobs(jobs);
  }, [jobs]);

  // Pump whenever jobs are (re)queued, not only when the list grows: retries and
  // jobs re-queued after a teardown (U10) keep the same length.
  const queuedCount = jobs.filter((job) => job.status === "queued").length;
  const reconnectCount = Object.keys(reconnecting).length;
  useEffect(() => {
    queueEnabledRef.current = queueEnabled;
    if (queueEnabled) pumpQueue();
  }, [queueEnabled, concurrency, jobs.length, queuedCount, reconnectCount, offline]);

  useEffect(() => {
    const update = () => setOffline(navigator.onLine === false);
    window.addEventListener("online", update);
    window.addEventListener("offline", update);
    return () => {
      window.removeEventListener("online", update);
      window.removeEventListener("offline", update);
    };
  }, []);

  // Countdown for the reconnect banner; ticks only while it is shown.
  useEffect(() => {
    if (reconnectCount === 0) return;
    const timer = window.setInterval(() => setClock(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [reconnectCount]);

  useEffect(() => {
    warmUpFFmpeg();
    return () => {
      // Do not revoke finished files' object URLs here: in dev the state survives
      // StrictMode/HMR remounts and those links must keep working. The page
      // unloading frees them anyway.
      interruptRunningJobs();
      preloadWorkerRef.current?.terminate();
      // Allow the next mount (React StrictMode remounts once in dev) to warm up
      // again; otherwise the status stays on "đang khởi tạo" forever.
      preloadWorkerRef.current = null;
      preloadStartedRef.current = false;
    };
  }, []);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    try {
      window.localStorage.setItem(THEME_STORAGE_KEY, theme);
    } catch {
      // Theme still applies for this session.
    }
  }, [theme]);

  useEffect(() => {
    zipsRef.current = zips;
    saveZips(zips);
  }, [zips]);

  // Restore finished files saved in IndexedDB (they only live in memory otherwise).
  useEffect(() => {
    let cancelled = false;
    const initial = jobsRef.current.length ? jobsRef.current : jobs;
    const doneIds = initial
      .filter((job) => job.status === "done" && !job.downloadUrl)
      .map((job) => job.id);
    void loadFiles(doneIds).then((files) => {
      if (cancelled) return;
      void pruneFiles(new Set(initial.map((job) => job.id)));
      setJobs((current) =>
        current.map((job) => {
          if (job.status !== "done" || job.downloadUrl) return job;
          const blob = files.get(job.id);
          if (blob) return { ...job, downloadUrl: URL.createObjectURL(blob) };
          // The file was never stored (older version / storage full): fetch it again.
          return {
            ...job,
            status: "queued",
            stage: "Cần tải lại",
            detail: "File chưa được lưu trước khi tải lại trang nên sẽ được tải lại.",
            phase: "metadata",
            progress: 0,
            filename: undefined,
          };
        }),
      );
      setFilesRestored(true);
      // Only when this visit restored unfinished work (not after a manual pause).
      setResumeHint(
        initial.some((job) => job.status === "queued") ||
          doneIds.some((id) => !files.has(id)),
      );
    });
    return () => {
      cancelled = true;
    };
  }, []);

  // Leaving the page while files are pending would lose them: ask first.
  const hasPendingWork =
    jobs.some(
      (job) =>
        job.status === "queued" ||
        job.status === "preparing" ||
        job.status === "processing" ||
        job.status === "fallback",
    ) ||
    Object.values(zips).some(
      (zip) => zip.status === "waiting" || zip.status === "building",
    );
  useEffect(() => {
    if (!hasPendingWork) return;
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [hasPendingWork]);

  // When every job of a ZIP batch has finished, bundle its files into one archive.
  useEffect(() => {
    if (!filesRestored) return;
    const batches = new Map<string, CartJob[]>();
    jobs.forEach((job) => {
      if (!job.zipBatch || !job.batchId) return;
      batches.set(job.batchId, [...(batches.get(job.batchId) ?? []), job]);
    });
    batches.forEach((batchJobs, batchId) => {
      const zip = zipsRef.current[batchId];
      if (!zip) {
        // Restored after a reload: track it again so it still ends in a ZIP.
        updateZip(batchId, {
          title: batchJobs[0].playlistTitle ?? "Playlist",
          status: "waiting",
        });
        return;
      }
      if (zip.status !== "waiting") return;
      const finished = batchJobs.every(
        (job) =>
          job.status === "done" ||
          job.status === "error" ||
          job.status === "cancelled",
      );
      if (finished && batchJobs.some((job) => job.downloadUrl)) {
        void buildBatchZip(batchId);
      }
    });
  }, [jobs, filesRestored]);

  const queueStats = useMemo(() => getQueueStats(jobs), [jobs]);

  // Finished files are kept in IndexedDB across reloads; show how much, so the
  // browser storage never grows unnoticed. Re-measured shortly after files are
  // saved or cleared (saveFile/deleteFiles are async).
  const [storage, setStorage] = useState<StorageUsage | null>(null);
  useEffect(() => {
    let cancelled = false;
    const timer = window.setTimeout(() => {
      void storageUsage().then((usage) => {
        if (!cancelled) setStorage(usage);
      });
    }, 1000);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [queueStats.done, jobs.length]);
  const storedLabel = storage && storage.bytes > 0 ? formatBytes(storage.bytes) : null;

  // Browser storage is "best effort" by default and may be evicted under pressure
  // (seen: jobs and files vanished together between sessions). Once files exist,
  // ask for persistent storage; Chrome decides silently, Firefox may ask.
  useEffect(() => {
    if (queueStats.done > 0) void navigator.storage?.persist?.().catch(() => false);
  }, [queueStats.done > 0]);

  // Screen readers: announce finished/failed songs (not every percent).
  const [announcement, setAnnouncement] = useState("");
  const lastStatusRef = useRef<Map<string, JobStatus> | null>(null);
  useEffect(() => {
    const previous = lastStatusRef.current;
    lastStatusRef.current = new Map(jobs.map((job) => [job.id, job.status]));
    if (!previous) return; // first render: restored jobs are not news
    const changed = jobs.filter(
      (job) => (job.status === "done" || job.status === "error") && previous.get(job.id) !== job.status,
    );
    if (changed.length === 1) {
      const [job] = changed;
      setAnnouncement(
        job.status === "done" ? `Xong: ${job.video.title}` : `Lỗi: ${job.video.title}. ${job.detail}`,
      );
    } else if (changed.length > 1) {
      const done = changed.filter((job) => job.status === "done").length;
      setAnnouncement(`Xong ${done} bài${changed.length > done ? `, ${changed.length - done} bài lỗi` : ""}.`);
    }
  }, [jobs]);

  // Progress in the tab title, so a long playlist can be followed from another tab.
  useEffect(() => {
    document.title = tabTitle({ ...queueStats, total: jobs.length }, APP_NAME);
  }, [queueStats, jobs.length]);

  // When the queue goes idle, notify unless a playlist ZIP is still on its way
  // (that one notifies itself once it is ready).
  const wasBusyRef = useRef(false);
  const doneAtStartRef = useRef(0);
  useEffect(() => {
    const busy = queueStats.running + queueStats.queued > 0;
    if (!wasBusyRef.current && busy) doneAtStartRef.current = queueStats.done;
    const finishedNow = queueStats.done - doneAtStartRef.current;
    if (wasBusyRef.current && !busy && finishedNow > 0) {
      const zipPending = Object.values(zipsRef.current).some(
        (zip) => zip.status === "waiting" || zip.status === "building",
      );
      if (!zipPending) notifyDone("Đã tải xong", `${finishedNow} bài đã sẵn sàng.`);
    }
    wasBusyRef.current = busy;
  }, [queueStats]);

  // "Dọn" deletes the browser copies of finished files: ask first (it cannot be undone).
  const [confirmClear, setConfirmClear] = useState(false);
  const clearButtonRef = useRef<HTMLButtonElement>(null);
  const keepButtonRef = useRef<HTMLButtonElement>(null);
  const finishedCount = jobs.length - queueStats.queued - queueStats.running;
  const failedCount = jobs.filter((job) => job.status === "error").length;

  function retryAllFailed() {
    jobsRef.current.filter((job) => job.status === "error").forEach((job) => retryJob(job.id));
    if (!queueEnabledRef.current) startQueue();
  }

  // Banner shows the job furthest into its reconnect tries.
  const reconnectEntries = Object.values(reconnecting);
  const reconnectInfo = reconnectEntries.length
    ? (() => {
        const worst = reconnectEntries.reduce((a, b) => (b.attempt > a.attempt ? b : a));
        return { attempt: worst.attempt, seconds: Math.max(0, Math.ceil((worst.until - clock) / 1000)) };
      })()
    : null;
  useEffect(() => {
    if (confirmClear) keepButtonRef.current?.focus();
  }, [confirmClear]);
  function closeClearConfirm() {
    setConfirmClear(false);
    window.setTimeout(() => clearButtonRef.current?.focus(), 0);
  }
  const completedPercent =
    jobs.length > 0 ? Math.round((queueStats.done / jobs.length) * 100) : 0;
  const queryIsPlaylist = isPlaylistUrl(query);

  // "Dán": one tap to paste a YouTube link (handy on phones). Hidden where the
  // browser cannot read the clipboard (e.g. Firefox); denial falls back to a hint.
  const queryInputRef = useRef<HTMLInputElement>(null);
  const canPaste = typeof navigator !== "undefined" && !!navigator.clipboard?.readText;
  const [pasteHint, setPasteHint] = useState<string | null>(null);
  async function pasteLink() {
    setPasteHint(null);
    try {
      const text = (await navigator.clipboard.readText()).trim();
      if (text) setQuery(text);
      else setPasteHint("Bộ nhớ tạm đang trống. Hãy sao chép link YouTube trước.");
    } catch {
      setPasteHint("Trình duyệt chưa cho đọc bộ nhớ tạm. Nhấn Ctrl+V (hoặc giữ ô nhập rồi chọn Dán).");
    }
    queryInputRef.current?.focus();
  }
  function tryExample(text: string) {
    setQuery(text);
    setPasteHint(null);
    queryInputRef.current?.focus();
  }
  const canLoadMore =
    !playlist &&
    Boolean(lastSearchQuery) &&
    !looksLikeUrl(lastSearchQuery) &&
    results.length >= searchLimit &&
    searchLimit < MAX_SEARCH_LIMIT;
  const supportedSummary = useMemo(() => {
    if (!metadata) return "";
    return `${metadata.audio_formats.length} audio stream, ${metadata.video_formats.length} video stream khả dụng`;
  }, [metadata]);
  const availableChoices = useMemo(() => {
    if (!metadata) return activeTab === "audio" ? audioChoices : videoChoices;
    const formats =
      activeTab === "audio" ? metadata.audio_formats : metadata.video_formats;
    const choices = formats
      .filter((format) => format.format_id)
      .map((format) =>
        activeTab === "audio"
          ? audioFormatChoice(format)
          : videoFormatChoice(format),
      );
    return choices.length > 0
      ? choices
      : activeTab === "audio"
        ? audioChoices
        : videoChoices;
  }, [activeTab, metadata]);

  async function handleSearch(event: FormEvent) {
    event.preventDefault();
    if (!query.trim()) return;
    if (!looksLikeUrl(query.trim()) && query.trim().length < 2) {
      setError("Hãy nhập ít nhất 2 ký tự hoặc dán một link YouTube.");
      return;
    }

    setError(null);
    // No level chosen yet: download as HE (defaultChoice already is), remember it, say so.
    if (!qualityPref) {
      applyTier("he", true);
      setTierNotice("Đang dùng mức Cao cấp (Gốc AAC .m4a). Bấm Đổi để chọn mức khác.");
    }
    setIsSearching(true);
    const nextQuery = query.trim();
    const isPlaylist = isPlaylistUrl(nextQuery);
    // A playlist takes minutes: ask (once, during this click) to notify when it is done.
    if (isPlaylist) requestDoneNotifications();
    try {
      setLastSearchQuery(nextQuery);
      setSearchLimit(INITIAL_SEARCH_LIMIT);
      if (isPlaylist) {
        const info = await getPlaylist(nextQuery);
        setPlaylist(info);
        setResults(info.entries);
        if (isAutoPlaylist) enqueuePlaylist(info, defaultChoice);
        return;
      }
      setPlaylist(null);
      const found = await searchVideos(nextQuery, INITIAL_SEARCH_LIMIT);
      setResults(found);
      // A single video URL needs no extra click: queue it (or open the picker).
      if (looksLikeUrl(nextQuery) && found.length === 1) {
        void handleDownloadClick(found[0]);
      }
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : isPlaylist
            ? "Không trích xuất được playlist."
            : "Không thể tìm kiếm video.",
      );
    } finally {
      setIsSearching(false);
    }
  }

  async function handleLoadMore() {
    if (!lastSearchQuery || isLoadingMore) return;

    const nextLimit = Math.min(
      MAX_SEARCH_LIMIT,
      searchLimit + SEARCH_LIMIT_STEP,
    );
    setError(null);
    setIsLoadingMore(true);
    try {
      setResults(await searchVideos(lastSearchQuery, nextLimit));
      setSearchLimit(nextLimit);
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Không tải thêm được kết quả.",
      );
    } finally {
      setIsLoadingMore(false);
    }
  }

  async function handleDownloadClick(video: SearchItem) {
    setError(null);
    if (!manualPick) {
      if (addJob(video, defaultChoice, useOriginalFile)) startQueue();
      return;
    }

    setActiveVideo(video);
    setMetadata(null);
    setActiveTab("audio");
    setSelectedChoice(audioChoices[2]);
    try {
      const nextMetadata = await getMetadata(video.url);
      setMetadata(nextMetadata);
      const bestAudio = nextMetadata.audio_formats[0];
      setSelectedChoice(bestAudio ? audioFormatChoice(bestAudio) : audioChoices[2]);
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : "Không lấy được danh sách định dạng.",
      );
    }
  }

  /** Keys of jobs waiting, running or done; failed/cancelled ones may be added again. */
  function activeJobKeys() {
    return new Set(
      jobsRef.current
        .filter((job) => job.status !== "error" && job.status !== "cancelled")
        .map((job) => jobKey(job.video.id, job.choice, job.useOriginal)),
    );
  }

  /** Adds the job unless the same song in the same format is already there. */
  function addJob(
    video: SearchItem,
    choice: DownloadChoice,
    useOriginal = useOriginalFile,
  ): boolean {
    if (activeJobKeys().has(jobKey(video.id, choice, useOriginal))) {
      setNotice(`“${video.title}” đã có trong hàng đợi với định dạng này.`);
      return false;
    }
    const job = makeJob(video, choice, useOriginal);
    // Keep the ref in step so a quick second click is caught before React re-renders.
    jobsRef.current = [...jobsRef.current, job];
    setJobs((current) => [...current, job]);
    setNotice(null);
    return true;
  }

  /** Queue every video of a playlist and start processing right away. */
  function enqueuePlaylist(info: PlaylistInfo, choice: DownloadChoice) {
    const width = Math.max(2, String(info.entries.length).length);
    const batchId = `${info.id}-${Date.now()}`;
    const active = activeJobKeys();
    const newJobs = info.entries
      .map((video, index) =>
        makeJob(video, choice, useOriginalFile, {
          filePrefix: `${String(index + 1).padStart(width, "0")} - `,
          playlistTitle: info.title,
          trackNumber: index + 1,
          trackTotal: info.entries.length,
          batchId,
          zipBatch: zipPlaylist,
        }),
      )
      .filter((job) => !active.has(jobKey(job.video.id, job.choice, job.useOriginal)));

    if (newJobs.length === 0) {
      setError("Toàn bộ video trong playlist đã có trong hàng đợi.");
      return;
    }
    if (zipPlaylist) updateZip(batchId, { title: info.title, status: "waiting" });
    setJobs((current) => [...current, ...newJobs]);
    startQueue();
  }

  function startQueue() {
    setError(null);
    setResumeHint(false);
    setQueueEnabled(true);
    queueEnabledRef.current = true;
    pumpQueue();
  }

  function pauseQueue() {
    setQueueEnabled(false);
    queueEnabledRef.current = false;
  }

  function retryJob(id: string) {
    cancelledJobsRef.current.delete(id);
    void deleteFiles([id]);
    setJobs((current) =>
      current.map((job) => {
        if (job.id !== id) return job;
        if (job.downloadUrl) URL.revokeObjectURL(job.downloadUrl);
        return {
          ...job,
          status: "queued",
          stage: "Đang chờ thử lại",
          detail: "Sẽ lấy liên kết tải mới từ YouTube rồi tải lại.",
          phase: "metadata",
          progress: 0,
          startedAt: undefined,
          updatedAt: undefined,
          filename: undefined,
          downloadUrl: undefined,
          error: undefined,
          note: undefined,
          attempts: undefined,
          retryAt: undefined,
        };
      }),
    );
    if (queueEnabledRef.current) window.setTimeout(pumpQueue, 0);
  }

  function cancelJob(id: string) {
    cancelledJobsRef.current.add(id);
    activeAbortRef.current.get(id)?.abort();
    activeWorkersRef.current.get(id)?.terminate();
    activeWorkersRef.current.delete(id);
    cancelResolversRef.current.get(id)?.();
    cancelResolversRef.current.delete(id);
    runningRef.current.delete(id);
    clearReconnecting(id);
    updateJob(id, {
      status: "cancelled",
      stage: "Đã hủy",
      detail: "Đã dừng. Bấm Thử lại để tải lại từ đầu.",
      phase: "done",
      progress: 100,
      updatedAt: Date.now(),
      error: undefined,
    });
    window.setTimeout(pumpQueue, 0);
  }

  /**
   * Stop every running job and put it back in the queue. Without this a teardown
   * terminated the transcoders, whose promises then never settled: the jobs stayed
   * "processing" forever and their slots were never freed (U10).
   */
  function interruptRunningJobs() {
    runGenRef.current += 1;
    const interrupted = new Set(runningRef.current);
    runningRef.current.clear();
    activeWorkersRef.current.forEach((worker) => worker.terminate());
    activeWorkersRef.current.clear();
    activeAbortRef.current.forEach((controller) => controller.abort());
    activeAbortRef.current.clear();
    cancelResolversRef.current.forEach((resolve) => resolve());
    cancelResolversRef.current.clear();
    if (interrupted.size === 0) return;
    const next = jobsRef.current.map((job) =>
      interrupted.has(job.id) &&
      (job.status === "preparing" || job.status === "processing" || job.status === "queued")
        ? {
            ...job,
            status: "queued" as const,
            stage: "Bị gián đoạn, đang xếp lại",
            detail: "Trang vừa tải lại phần xử lý nên job này sẽ được chạy lại từ đầu.",
            phase: "metadata" as const,
            progress: 0,
            updatedAt: Date.now(),
          }
        : job,
    );
    jobsRef.current = next;
    setJobs(next);
  }

  function pumpQueue() {
    if (!queueEnabledRef.current) return;
    // Lost connection: finish (or wait out) the running jobs, start nothing new.
    if (navigator.onLine === false || Object.keys(reconnectingRef.current).length > 0) return;
    const slots = Math.max(0, concurrency - runningRef.current.size);
    if (slots === 0) return;

    const nextJobs = jobsRef.current
      .filter(
        (job) =>
          job.status === "queued" &&
          !runningRef.current.has(job.id) &&
          !(job.retryAt && job.retryAt > Date.now()),
      )
      .slice(0, slots);
    const gen = runGenRef.current;
    nextJobs.forEach((job) => {
      runningRef.current.add(job.id);
      void runJob(job).finally(() => {
        // A stale run must not free a slot the job's new run now holds.
        if (gen !== runGenRef.current) return;
        runningRef.current.delete(job.id);
        pumpQueue();
      });
    });
  }

  async function runJob(job: CartJob) {
    if (cancelledJobsRef.current.has(job.id)) return;
    const gen = runGenRef.current;
    const stale = () => gen !== runGenRef.current;
    const startedAt = Date.now();
    updateJob(job.id, {
      status: "preparing",
      stage: "Đang chuẩn bị",
      detail: "Đang lấy liên kết tải từ YouTube…",
      phase: "metadata",
      progress: 2,
      startedAt,
      updatedAt: startedAt,
      error: undefined,
      note: undefined,
      retryAt: undefined,
    });

    try {
      const stream = await extractStreamWithRetry(job);
      if (stale() || cancelledJobsRef.current.has(job.id)) return;
      updateJob(job.id, {
        status: "processing",
        stage: job.useOriginal ? "Đang tải file gốc" : "Đang bắt đầu tải",
        detail: job.useOriginal
          ? "Tải nguyên file từ YouTube, không xử lý thêm."
          : "Đã có liên kết tải, đang bắt đầu…",
        phase: job.useOriginal ? "download" : "metadata",
        progress: 4,
        source: describeSource(stream.streams.find((part) => part.kind === "audio")),
        updatedAt: Date.now(),
      });
      if (job.useOriginal) {
        await downloadOriginalJob(job, stream);
        return;
      }
      await transcodeJob(job, stream);
    } catch (err) {
      if (stale() || cancelledJobsRef.current.has(job.id)) return;
      const message =
        err instanceof Error ? err.message : "Tải xuống thất bại.";
      failJob(
        job.id,
        message,
        err instanceof ApiError ? err.status : undefined,
        err instanceof NetworkLostError,
      );
    } finally {
      // Refs now belong to the job's next run (if any); leave them alone.
      if (!stale()) {
        clearReconnecting(job.id);
        activeWorkersRef.current.delete(job.id);
        activeAbortRef.current.delete(job.id);
        cancelResolversRef.current.delete(job.id);
      }
    }
  }

  /** Playlists fire many requests; back off and retry when the backend rate-limits us. */
  async function extractStreamWithRetry(job: CartJob) {
    // Cancel ends a reconnect pause too (downloadOriginalJob replaces this later).
    const controller = new AbortController();
    activeAbortRef.current.set(job.id, controller);
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await withReconnect(
          () => extractStream(job.video.url, toBackendFormatId(job.choice)),
          {
            signal: controller.signal,
            onAttempt: (n, delayMs) => {
              markReconnecting(job.id, n, delayMs);
              updateJob(job.id, {
                stage: "Mất kết nối",
                detail: `Mất kết nối – thử lại ${n}/${MAX_RECONNECTS} sau ${Math.round(delayMs / 1000)}s.`,
                updatedAt: Date.now(),
              });
            },
            onRecovered: () => clearReconnecting(job.id),
          },
        );
      } catch (err) {
        const rateLimited = err instanceof ApiError && err.status === 429;
        if (
          !rateLimited ||
          attempt >= RATE_LIMIT_RETRIES ||
          cancelledJobsRef.current.has(job.id)
        ) {
          throw err;
        }
        const waitMs = RATE_LIMIT_BASE_WAIT_MS * (attempt + 1);
        updateJob(job.id, {
          stage: "YouTube đang giới hạn lượt tải",
          detail: `YouTube tạm giới hạn số lượt, tự thử lại sau ${waitMs / 1000} giây.`,
          updatedAt: Date.now(),
        });
        await new Promise((resolve) => window.setTimeout(resolve, waitMs));
        if (cancelledJobsRef.current.has(job.id)) throw err;
      }
    }
  }

  function transcodeJob(job: CartJob, stream: ExtractStreamResponse) {
    return new Promise<void>((resolve) => {
      const worker = createTranscoder();
      activeWorkersRef.current.set(job.id, worker);
      cancelResolversRef.current.set(job.id, resolve);

      worker.onmessage = (event: { data: WorkerMessage }) => {
        if (cancelledJobsRef.current.has(job.id)) {
          worker.terminate();
          resolve();
          return;
        }
        const message = event.data;
        if (message.type === "PROGRESS") {
          if (message.reconnect) {
            markReconnecting(job.id, message.reconnect.attempt, message.reconnect.delayMs);
          } else {
            clearReconnecting(job.id);
          }
          updateJob(job.id, {
            status: "processing",
            stage: message.stage ?? "Đang xử lý",
            detail:
              message.detail ?? phaseWaitHint(message.phase ?? "transcode"),
            phase: message.phase ?? "transcode",
            progress: clampProgress(message.progress),
            updatedAt: Date.now(),
          });
          return;
        }

        if (message.type === "ERROR") {
          worker.terminate();
          activeWorkersRef.current.delete(job.id);
          cancelResolversRef.current.delete(job.id);
          if (message.networkLost) {
            // The original file comes over the same dead connection: no fallback.
            failJob(job.id, message.error, undefined, true);
            resolve();
            return;
          }
          void fallbackOriginal(job, stream, message.error).finally(resolve);
          return;
        }

        if (message.type === "DONE") {
          const blob = new Blob([message.buffer], { type: message.mimeType });
          const objectUrl = URL.createObjectURL(blob);
          keepFile(job.id, blob);
          const filename = safeFilename(
            `${job.filePrefix ?? ""}${stream.title || job.video.title}`,
            message.extension,
          );
          if (!job.zipBatch) triggerBrowserDownload(objectUrl, filename);
          updateJob(job.id, {
            status: "done",
            stage: "Hoàn tất",
            detail:
              "File đã tạo xong. Nếu browser chưa tự lưu file, bấm Tải file.",
            phase: "done",
            progress: 100,
            filename,
            downloadUrl: objectUrl,
            updatedAt: Date.now(),
          });
          worker.terminate();
          activeWorkersRef.current.delete(job.id);
          cancelResolversRef.current.delete(job.id);
          resolve();
        }
      };

      worker.postMessage({
        type: "TRANSCODE",
        streams: stream.streams,
        choice: job.choice,
        corsProxyUrl: CORS_PROXY_URL,
        fastEncode: fastEncodeRef.current,
        tags: buildMp3Tags({
          title: stream.title || job.video.title,
          channel: job.video.channel,
          videoId: job.video.id,
          album: job.playlistTitle,
          trackNumber: job.trackNumber,
          trackTotal: job.trackTotal,
        }),
      });
    });
  }

  async function downloadOriginalJob(
    job: CartJob,
    stream: ExtractStreamResponse,
  ) {
    const firstStream = stream.streams[0];
    const controller = new AbortController();
    activeAbortRef.current.set(job.id, controller);
    try {
      updateJob(job.id, {
        status: "processing",
        stage: "Đang tải file gốc",
        detail: "Đang tải trực tiếp stream gốc, không chuyển mã.",
        phase: "download",
        progress: 6,
        updatedAt: Date.now(),
      });
      const blob = await fetchStreamBlob(
        firstStream.url,
        (progress) => {
          if (cancelledJobsRef.current.has(job.id)) return;
          clearReconnecting(job.id);
          updateJob(job.id, {
            status: "processing",
            stage: "Đang tải file gốc",
            detail: "Đang tải…",
            phase: "download",
            progress: Math.min(98, progress),
            updatedAt: Date.now(),
          });
        },
        controller.signal,
        (n, delayMs) => {
          markReconnecting(job.id, n, delayMs);
          updateJob(job.id, {
            stage: "Mất kết nối",
            detail: `Mất kết nối – thử lại ${n}/${MAX_RECONNECTS} sau ${Math.round(delayMs / 1000)}s. Phần đã tải được giữ lại.`,
            updatedAt: Date.now(),
          });
        },
      );
      if (cancelledJobsRef.current.has(job.id)) return;
      const extension =
        firstStream.ext ?? (job.choice.mediaType === "audio" ? "m4a" : "mp4");
      const filename = safeFilename(
        `${job.filePrefix ?? ""}${stream.title || job.video.title} original`,
        extension,
      );
      const objectUrl = URL.createObjectURL(blob);
      keepFile(job.id, blob);
      if (!job.zipBatch) triggerBrowserDownload(objectUrl, filename);
      updateJob(job.id, {
        status: "done",
        stage: "Đã tải file gốc",
        detail:
          "File gốc đã sẵn sàng.",
        phase: "done",
        progress: 100,
        filename,
        downloadUrl: objectUrl,
        updatedAt: Date.now(),
      });
    } catch (err) {
      if (cancelledJobsRef.current.has(job.id)) return;
      const message =
        err instanceof Error ? err.message : "Tải file gốc thất bại.";
      failJob(job.id, message, undefined, err instanceof NetworkLostError);
    } finally {
      activeAbortRef.current.delete(job.id);
    }
  }

  async function fallbackOriginal(
    job: CartJob,
    stream: ExtractStreamResponse,
    reason: string,
  ) {
    try {
      updateJob(job.id, {
        status: "fallback",
        stage: "Chuyển sang tải file gốc",
        detail: "Không xử lý được nên tải nguyên file gốc. Lý do: " + reason,
        phase: "fallback",
        progress: 5,
        updatedAt: Date.now(),
      });
      await downloadOriginalJob(job, stream);
      updateJob(job.id, {
        note: `Đã tải nguyên file gốc thay vì xử lý. Lý do: ${reason}`,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : reason;
      failJob(job.id, message);
    }
  }

  function warmUpFFmpeg() {
    if (
      preloadStartedRef.current ||
      warmStatus === "warming" ||
      warmStatus === "ready"
    )
      return;
    preloadStartedRef.current = true;

    setWarmStatus("warming");
    setWarmDetail("Đang khởi động bộ chuyển đổi (chỉ lâu ở lần đầu).");
    const worker = createTranscoder();
    preloadWorkerRef.current?.terminate();
    preloadWorkerRef.current = worker;

    worker.onmessage = (event: { data: WorkerMessage }) => {
      const message = event.data;
      if (message.type === "PROGRESS") {
        setWarmDetail(
          `${message.stage ?? "Đang khởi tạo"} - ${message.progress}%`,
        );
        return;
      }
      if (message.type === "READY") {
        setWarmStatus("ready");
        setWarmDetail("Bộ chuyển đổi đã sẵn sàng.");
      }
      if (message.type === "ERROR") {
        setWarmStatus("error");
        setWarmDetail(message.error);
        preloadStartedRef.current = false;
        worker.terminate();
      }
    };
    worker.postMessage({ type: "PRELOAD" });
  }

  /**
   * Mark a job as failed -- or, for transient errors (timeouts, 5xx, dropped
   * connections, expired stream URLs), queue it again with backoff so one hiccup
   * does not drop a song from a playlist ZIP.
   */
  function failJob(id: string, message: string, status?: number, networkLost = false) {
    clearReconnecting(id);
    const attempt = jobsRef.current.find((job) => job.id === id)?.attempts ?? 1;
    // networkLost: 10 reconnects already failed; those do not use the 3 normal attempts.
    if (!networkLost && isRetryable(status) && attempt < MAX_JOB_ATTEMPTS) {
      const delay = retryDelayMs(attempt);
      updateJob(id, {
        status: "queued",
        stage: `Tự thử lại (lần ${attempt + 1}/${MAX_JOB_ATTEMPTS})`,
        detail: `${message} · Sẽ thử lại sau ${delay / 1000}s.`,
        phase: "metadata",
        progress: 0,
        attempts: attempt + 1,
        retryAt: Date.now() + delay,
        error: undefined,
        updatedAt: Date.now(),
      });
      window.setTimeout(pumpQueue, delay + 50);
      return;
    }
    updateJob(id, {
      status: "error",
      stage: "Thất bại",
      detail: message,
      phase: "done",
      progress: 100,
      error:
        attempt > 1 && !networkLost ? `${message} (đã thử ${attempt} lần)` : message,
      updatedAt: Date.now(),
    });
  }

  function updateJob(id: string, patch: Partial<CartJob>) {
    setJobs((current) =>
      current.map((job) => {
        if (job.id !== id) return job;
        if (
          patch.downloadUrl &&
          job.downloadUrl &&
          job.downloadUrl !== patch.downloadUrl
        ) {
          URL.revokeObjectURL(job.downloadUrl);
        }
        return { ...job, ...patch };
      }),
    );
  }

  function removeJob(id: string) {
    clearReconnecting(id);
    setJobs((current) => {
      const target = current.find((job) => job.id === id);
      if (target?.downloadUrl) URL.revokeObjectURL(target.downloadUrl);
      return current.filter((job) => job.id !== id);
    });
    void deleteFiles([id]);
  }

  function clearFinishedJobs() {
    const remaining = Object.fromEntries(
      Object.entries(zipsRef.current).filter(([, zip]) => {
        const keep = zip.status === "waiting" || zip.status === "building";
        if (!keep) revokeZipUrls(zip);
        return keep;
      }),
    );
    zipsRef.current = remaining;
    setZips(remaining);
    setJobs((current) => {
      const finished = current.filter(
        (job) =>
          job.status === "done" ||
          job.status === "error" ||
          job.status === "cancelled",
      );
      finished.forEach((job) => {
        if (job.downloadUrl) URL.revokeObjectURL(job.downloadUrl);
      });
      void deleteFiles(finished.map((job) => job.id));
      return current.filter(
        (job) =>
          job.status !== "done" &&
          job.status !== "error" &&
          job.status !== "cancelled",
      );
    });
  }

  function updateZip(batchId: string, patch: Partial<ZipBatch>) {
    const current = zipsRef.current[batchId];
    if (current && patch.url && current.url !== patch.url) revokeZipUrls(current);
    const next = {
      ...zipsRef.current,
      [batchId]: { ...(current ?? { title: "Playlist", status: "waiting" }), ...patch },
    };
    zipsRef.current = next;
    setZips(next);
  }

  async function buildBatchZip(batchId: string) {
    const zip = zipsRef.current[batchId];
    if (!zip || zip.status === "building") return;
    updateZip(batchId, { status: "building", error: undefined });
    try {
      const files = jobsRef.current.filter(
        (job) => job.batchId === batchId && job.status === "done" && job.downloadUrl && job.filename,
      );
      if (files.length === 0) throw new Error("Chưa có file nào tải xong để nén.");
      // Names are made unique across the whole playlist, not per part.
      const names = uniqueNames(files.map((job) => job.filename as string));
      const entries = await Promise.all(
        files.map(async (job, index) => ({
          name: names[index],
          data: await (await fetch(job.downloadUrl as string)).blob(),
        })),
      );
      const plan = planZipParts(entries.map((entry) => ({ name: entry.name, size: entry.data.size })));
      const parts: ZipPart[] = [];
      for (let index = 0; index < plan.length; index += 1) {
        const blob = await buildZip(plan[index].map((entryIndex) => entries[entryIndex]));
        const label = plan.length > 1 ? `${zip.title} (phần ${index + 1})` : zip.title;
        const part = { url: URL.createObjectURL(blob), filename: safeFilename(label, "zip"), size: blob.size };
        triggerBrowserDownload(part.url, part.filename);
        parts.push(part);
      }
      setAnnouncement(`File ZIP “${zip.title}” đã sẵn sàng.`);
      notifyDone(
        `“${zip.title}” đã sẵn sàng`,
        `${files.length} bài · ${formatBytes(parts.reduce((sum, part) => sum + part.size, 0))}`,
      );
      updateZip(batchId, {
        status: "ready",
        url: parts[0].url,
        filename: parts[0].filename,
        parts: parts.length > 1 ? parts : undefined,
        count: files.length,
        size: parts.reduce((sum, part) => sum + part.size, 0),
      });
    } catch (err) {
      updateZip(batchId, {
        status: "error",
        error: err instanceof Error ? err.message : "Không nén được playlist.",
      });
    }
  }

  async function runDiagnostics() {
    setIsCheckingDiagnostics(true);
    const next = initialDiagnostics().map((item) => ({
      ...item,
      status: "checking" as const,
      detail: "Đang kiểm tra...",
    }));
    setDiagnostics(next);

    const results: DiagnosticItem[] = [
      {
        id: "api-url",
        label: "API base URL",
        status: API_BASE_URL ? "ok" : "error",
        detail: API_BASE_URL || "Chưa cấu hình VITE_API_BASE_URL.",
      },
      {
        id: "worker-url",
        label: "CORS Worker URL",
        status: CORS_PROXY_URL ? "ok" : "error",
        detail: CORS_PROXY_URL || "Chưa cấu hình VITE_CORS_PROXY_URL.",
      },
      {
        id: "isolation",
        label: "Cross-origin isolation",
        status: window.crossOriginIsolated ? "ok" : "error",
        detail: window.crossOriginIsolated
          ? "COOP/COEP đang hoạt động."
          : "Thiếu COOP/COEP. FFmpeg.wasm có thể lỗi ở runtime.",
      },
      await checkHealthDiagnostic(),
      await checkAssetDiagnostic("/ffmpeg/ffmpeg-core.wasm", "FFmpeg wasm"),
      await checkWorkerDiagnostic(),
    ];

    setDiagnostics(results);
    setIsCheckingDiagnostics(false);
  }

  return (
    <div className="min-h-screen bg-bg text-fg">
      <header className="border-b border-line bg-card/80 backdrop-blur">
        <div className="mx-auto flex h-14 max-w-3xl items-center justify-between px-4">
          <div className="flex items-center gap-2.5">
            <img
              src="/pb-logo.png"
              alt=""
              className="h-7 w-7 rounded-md border border-line object-cover"
            />
            <span className="text-[15px] font-semibold">PB Media Fetch</span>
          </div>
          <button
            onClick={() => setTheme(theme === "dark" ? "light" : "dark")}
            className="icon-btn"
            aria-label="Đổi giao diện sáng/tối"
            title="Đổi giao diện sáng/tối"
          >
            {theme === "dark" ? (
              <Sun className="h-4 w-4" />
            ) : (
              <Moon className="h-4 w-4" />
            )}
          </button>
        </div>
      </header>

      <main className="mx-auto max-w-3xl space-y-8 px-4 py-10">
        <div>
          <h1 className="text-[28px] font-bold leading-tight sm:text-3xl">
            Lưu playlist YouTube, giữ nguyên chất lượng gốc
          </h1>
          <p className="mt-2 text-[15px] text-muted">
            Dán link playlist hoặc bài hát. Ở mức Cao cấp, âm thanh giữ đúng
            luồng gốc YouTube cung cấp, kèm tên bài, album và ảnh bìa.
          </p>
          <ul className="mt-4 grid gap-2 text-sm text-muted sm:grid-cols-3">
            {[
              "Không nén lại, bỏ qua bản bị nén dải động",
              "Đủ tên bài, album, số bài, ảnh bìa",
              "Cả playlist trong 1 file ZIP, không quảng cáo",
            ].map((benefit) => (
              <li key={benefit} className="flex items-start gap-2">
                <Check className="mt-0.5 h-4 w-4 shrink-0 text-ok" aria-hidden="true" />
                {benefit}
              </li>
            ))}
          </ul>
          <p className="mt-3 text-xs text-muted">
            YouTube không có bản lossless; đây là chất lượng cao nhất YouTube có.
          </p>
        </div>

        <form onSubmit={handleSearch} className="card space-y-4 p-5">
          <div className="space-y-1.5">
            <label htmlFor="query" className="field-label">
              Đường dẫn hoặc từ khóa
            </label>
            <div className="flex gap-2">
              <input
                id="query"
                ref={queryInputRef}
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                className="field min-w-0 flex-1"
                placeholder="https://www.youtube.com/playlist?list=..."
                autoComplete="off"
              />
              {canPaste ? (
                <button type="button" onClick={() => void pasteLink()} className="btn-outline h-12 shrink-0 sm:h-10">
                  Dán
                </button>
              ) : null}
            </div>
            {pasteHint ? <p className="text-xs text-warn">{pasteHint}</p> : null}
            <p className="text-xs text-muted">
              {queryIsPlaylist
                ? isAutoPlaylist
                  ? zipPlaylist
                    ? "Đã nhận diện playlist: sẽ trích xuất từng video, tải toàn bộ rồi nén thành 1 file ZIP."
                    : "Đã nhận diện playlist: sẽ trích xuất từng video và tải toàn bộ."
                  : "Đã nhận diện playlist: sẽ hiển thị danh sách video."
                : "Hỗ trợ youtube.com, youtu.be, music.youtube.com và link playlist."}
            </p>
          </div>

          {pickerOpen ? (
            <QualityPicker
              current={qualityPref?.tier ?? null}
              onSelect={(tier) => applyTier(tier, false)}
              onConfirm={(tier) => applyTier(tier, true)}
            />
          ) : (
            <div className="space-y-1.5">
              <div className="flex items-center justify-between gap-3 text-sm">
                <p className="min-w-0">
                  <span className="text-muted">Mức: </span>
                  <span className="font-medium">{tierInfo(qualityPref?.tier ?? "he").name}</span>
                  {qualityPref?.tier !== "custom" ? (
                    <span className="text-muted"> · {tierInfo(qualityPref?.tier ?? "he").format}</span>
                  ) : null}
                </p>
                <button
                  type="button"
                  onClick={() => setPickerOpen(true)}
                  className="btn-ghost shrink-0"
                  aria-label="Đổi mức chất lượng"
                >
                  Đổi
                </button>
              </div>
              {tierNotice ? (
                <p className="text-xs text-muted" role="status">
                  {tierNotice}
                </p>
              ) : null}
              {qualityPref?.tier === "custom" ? (
                <>
                  <label htmlFor="format" className="field-label">
                    Định dạng
                  </label>
                  <PresetSelect
                    id="format"
                    value={defaultChoice}
                    manual={manualPick}
                    onChange={(choice) => {
                      setManualPick(false);
                      setDefaultChoice(choice);
                      const pref: QualityPreference = { tier: "custom", presetKey: presetKey(choice) };
                      setQualityPref(pref);
                      saveQualityPref(pref);
                    }}
                    onManual={() => setManualPick(true)}
                  />
                  {isOpusChoice(defaultChoice) && !manualPick ? (
                    <p className="text-xs text-warn">
                      File .opus không phát được trên Walkman/iPhone/Apple Music. Dùng các máy đó, chọn “Gốc AAC .m4a”.
                    </p>
                  ) : null}
                </>
              ) : null}
            </div>
          )}

          {queryIsPlaylist ? (
            <Toggle
              checked={zipPlaylist}
              onChange={setZipPlaylist}
              title="Gộp playlist thành 1 file ZIP"
              detail="Tải xong cả playlist mới lưu một lần thành Tên playlist.zip, thay vì từng file."
            />
          ) : null}

          <details className="group rounded-md border border-line">
            <summary className="flex cursor-pointer list-none items-center justify-between px-3 py-2.5 text-sm font-medium">
              Tùy chọn
              <ChevronDown className="h-4 w-4 text-muted transition group-open:rotate-180" />
            </summary>
            <div className="space-y-3 border-t border-line px-3 py-3">
              <Toggle
                checked={isAutoPlaylist}
                onChange={setIsAutoPlaylist}
                title="Tự tải cả playlist"
                detail="Dán link playlist là tự thêm mọi video vào hàng đợi và bắt đầu tải."
              />
              {qualityPref?.tier === "custom" ? (
              <>
              <Toggle
                checked={useOriginalFile}
                onChange={setUseOriginalFile}
                title="Tải file gốc"
                detail="Tải nguyên file YouTube (webm/m4a/mp4), không gắn tên bài hay ảnh bìa. Muốn giữ chất lượng gốc có kèm thẻ, chọn “Chất lượng gốc” ở Định dạng."
              />
              <Toggle
                checked={fastEncode}
                onChange={setFastEncode}
                title="Chuyển mã MP3 nhanh"
                detail="Nhanh hơn khoảng 1,5 lần với mix dài, chất lượng âm thanh giảm nhẹ ở cùng bitrate."
              />
              <Toggle
                checked={manualPick}
                onChange={setManualPick}
                title="Chọn chất lượng thủ công"
                detail="Xem danh sách stream thật (bitrate, độ phân giải, dung lượng) trước khi thêm."
              />
              </>
              ) : (
                <p className="text-xs text-muted">
                  Muốn chỉnh định dạng, tải file gốc hoặc chọn thủ công, chọn mức “Khác”.
                </p>
              )}
            </div>
          </details>

          <button
            type="submit"
            disabled={isSearching || !query.trim()}
            className="btn-primary w-full"
          >
            {isSearching ? (
              <Loader2 className="h-4 w-4 animate-spin" />
            ) : queryIsPlaylist ? (
              <ListMusic className="h-4 w-4" />
            ) : looksLikeUrl(query.trim()) ? (
              <Download className="h-4 w-4" />
            ) : (
              <Search className="h-4 w-4" />
            )}
            {isSearching
              ? queryIsPlaylist
                ? "Đang trích xuất playlist..."
                : "Đang xử lý..."
              : queryIsPlaylist
                ? isAutoPlaylist
                  ? "Lấy playlist & tải"
                  : "Lấy playlist"
                : looksLikeUrl(query.trim())
                  ? "Tải xuống"
                  : "Tìm kiếm"}
          </button>

          <p className="text-xs leading-5 text-muted">
            Xử lý tối đa {concurrency} file cùng lúc.{" "}
            {zipPlaylist
              ? "Playlist được lưu thành 1 file ZIP khi tải xong tất cả video."
              : 'Lần đầu tải nhiều file, trình duyệt có thể hỏi quyền "tải xuống nhiều tệp", hãy chọn Cho phép.'}
          </p>
        </form>

        {error && (
          <div className="rounded-md border border-danger/30 bg-danger/10 px-4 py-3 text-sm text-danger">
            {error}
          </div>
        )}
        {notice && (
          <div
            role="status"
            className="flex items-start justify-between gap-3 rounded-md border border-accent/30 bg-accent/10 px-4 py-3 text-sm"
          >
            <span>{notice}</span>
            <button
              type="button"
              onClick={() => setNotice(null)}
              className="icon-btn shrink-0 border-transparent"
              aria-label="Đóng thông báo"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        )}

        {playlist ? (
          <section className="card flex flex-col gap-4 p-4 sm:flex-row sm:items-center">
            {playlist.thumbnail ? (
              <img
                src={playlist.thumbnail}
                alt=""
                className="aspect-video w-full rounded-md object-cover sm:w-36"
              />
            ) : null}
            <div className="min-w-0 flex-1">
              <p className="text-xs font-medium uppercase tracking-wide text-muted">
                Playlist
              </p>
              <h2 className="mt-0.5 line-clamp-2 font-semibold">
                {playlist.title}
              </h2>
              <p className="mt-1 text-sm text-muted">
                {playlist.channel ? `${playlist.channel} · ` : ""}
                {playlist.total} video
                {playlist.skipped
                  ? ` · bỏ qua ${playlist.skipped} video riêng tư/đã xóa`
                  : ""}
              </p>
              {truncationNotice(playlist) ? (
                <p className="mt-1 text-sm text-warn">{truncationNotice(playlist)}</p>
              ) : null}
            </div>
            <button
              onClick={() => {
                setError(null);
                enqueuePlaylist(playlist, defaultChoice);
              }}
              className="btn-primary shrink-0"
            >
              <Download className="h-4 w-4" />
              Tải toàn bộ ({playlist.total})
            </button>
          </section>
        ) : null}

        {results.length > 0 ? (
          <section className="space-y-3">
            <div className="flex items-baseline justify-between">
              <h2 className="text-lg font-semibold">
                {playlist ? "Video trong playlist" : "Kết quả"}
              </h2>
              <span className="text-sm text-muted">{results.length} video</span>
            </div>
            <ul className="card divide-y divide-line">
              {results.map((item, index) => (
                <li
                  key={`${item.id}-${item.url}`}
                  className="flex items-center gap-3 p-3"
                >
                  {playlist ? (
                    <span className="w-6 shrink-0 text-right text-xs tabular-nums text-muted">
                      {index + 1}
                    </span>
                  ) : null}
                  <div className="relative aspect-video w-28 shrink-0 overflow-hidden rounded bg-subtle">
                    {item.thumbnail ? (
                      <img
                        src={item.thumbnail}
                        alt=""
                        loading="lazy"
                        className="h-full w-full object-cover"
                      />
                    ) : null}
                    <span className="absolute bottom-1 right-1 rounded bg-black/75 px-1 text-[10px] font-medium text-white">
                      {formatDuration(item.duration)}
                    </span>
                  </div>
                  <div className="min-w-0 flex-1">
                    <p className="line-clamp-2 text-sm font-medium leading-5">
                      {item.title}
                    </p>
                    <p className="mt-0.5 line-clamp-1 text-xs text-muted">
                      {item.channel ?? "Kênh không rõ"}
                    </p>
                  </div>
                  <button
                    onClick={() => void handleDownloadClick(item)}
                    className="btn-ghost shrink-0"
                    aria-label={`Thêm ${item.title} vào hàng đợi`}
                  >
                    <Plus className="h-4 w-4" />
                    <span className="hidden sm:inline">Thêm</span>
                  </button>
                </li>
              ))}
            </ul>
            {canLoadMore ? (
              <div className="flex justify-center">
                <button
                  onClick={() => void handleLoadMore()}
                  disabled={isLoadingMore}
                  className="btn-outline"
                >
                  {isLoadingMore ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : null}
                  Tải thêm kết quả
                </button>
              </div>
            ) : null}
          </section>
        ) : null}

        <section className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="text-lg font-semibold">Hàng đợi</h2>
              <p className="text-sm text-muted">
                {jobs.length === 0
                  ? "Chưa có bài nào."
                  : `${queueStats.running} đang chạy · ${queueStats.queued} chờ · ${queueStats.done}/${jobs.length} xong${storedLabel ? ` · trình duyệt đang giữ ${storedLabel}` : ""}`}
              </p>
            </div>
            <div className="flex flex-wrap gap-2">
              {failedCount > 0 ? (
                <button onClick={retryAllFailed} className="btn-outline">
                  <RefreshCcw className="h-4 w-4" />
                  Thử lại {failedCount} bài lỗi
                </button>
              ) : null}
              <button
                ref={clearButtonRef}
                onClick={() => setConfirmClear(true)}
                disabled={finishedCount === 0}
                aria-expanded={confirmClear}
                className="btn-outline"
                title={
                  storedLabel
                    ? `Xóa các job đã xong/lỗi/hủy và giải phóng tới ${storedLabel} trong trình duyệt`
                    : "Xóa các job đã xong/lỗi/hủy"
                }
              >
                <Trash2 className="h-4 w-4" />
                Dọn
              </button>
              <button
                onClick={queueEnabled ? pauseQueue : startQueue}
                disabled={
                  !queueEnabled && !jobs.some((job) => job.status === "queued")
                }
                className="btn-primary"
              >
                {queueEnabled ? (
                  <Pause className="h-4 w-4" />
                ) : (
                  <Play className="h-4 w-4" />
                )}
                {queueEnabled ? "Tạm dừng" : "Bắt đầu"}
              </button>
            </div>
          </div>
          {jobs.length === 0 ? (
            <div className="card space-y-3 p-4 text-sm">
              <p className="text-muted">
                Mở playlist hoặc bài hát trên YouTube, chọn <strong className="text-fg">Chia sẻ → Sao chép đường liên kết</strong>, rồi dán vào ô phía trên. Hoặc tìm theo tên bài.
              </p>
              <div className="flex flex-wrap gap-2">
                {canPaste ? (
                  <button type="button" onClick={() => void pasteLink()} className="btn-outline">
                    Dán link vừa sao chép
                  </button>
                ) : null}
                <button type="button" onClick={() => tryExample("Phan Mạnh Quỳnh")} className="btn-outline">
                  Thử tìm: Phan Mạnh Quỳnh
                </button>
              </div>
            </div>
          ) : null}
          {confirmClear && finishedCount > 0 ? (
            <div
              role="alertdialog"
              aria-label="Xác nhận dọn hàng đợi"
              aria-describedby="clear-confirm-text"
              onKeyDown={(event) => {
                if (event.key === "Escape") closeClearConfirm();
              }}
              className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-danger/30 bg-danger/10 px-4 py-3"
            >
              <p id="clear-confirm-text" className="text-sm">
                {clearSummary(finishedCount, storedLabel)}
              </p>
              <div className="flex gap-2">
                <button ref={keepButtonRef} onClick={closeClearConfirm} className="btn-outline">
                  Giữ lại
                </button>
                <button
                  onClick={() => {
                    clearFinishedJobs();
                    closeClearConfirm();
                  }}
                  className="btn-danger"
                >
                  <Trash2 className="h-4 w-4" />
                  Xóa
                </button>
              </div>
            </div>
          ) : null}
          {reconnectCount > 0 || (offline && queueStats.running + queueStats.queued > 0) ? (
            <div
              role="status"
              className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-warn/30 bg-warn/10 px-4 py-3 text-sm text-warn"
            >
              <p className="flex min-w-0 items-start gap-2">
                <WifiOff className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                <span>
                  {reconnectInfo
                    ? `Mất kết nối – đang thử kết nối lại (lần ${reconnectInfo.attempt}/${MAX_RECONNECTS}${
                        reconnectInfo.seconds > 0 ? `, sau ${reconnectInfo.seconds} giây` : ""
                      }).`
                    : "Trình duyệt báo đang mất mạng."}{" "}
                  Phần đã tải được giữ lại; bài mới sẽ bắt đầu khi có mạng.
                </span>
              </p>
              {reconnectInfo ? (
                <button onClick={retryNow} className="btn-outline shrink-0">
                  <RefreshCcw className="h-4 w-4" />
                  Thử ngay
                </button>
              ) : null}
            </div>
          ) : null}
          {storageFull ? (
            <div
              role="alert"
              className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-warn/30 bg-warn/10 px-4 py-3 text-sm text-warn"
            >
              <p className="min-w-0 flex-1">{storageFullMessage(storedLabel)}</p>
              <div className="flex gap-2">
                {finishedCount > 0 ? (
                  <button
                    onClick={() => {
                      setStorageFull(false);
                      setConfirmClear(true);
                    }}
                    className="btn-outline"
                  >
                    <Trash2 className="h-4 w-4" />
                    Dọn
                  </button>
                ) : null}
                <button onClick={() => setStorageFull(false)} className="btn-ghost">
                  Đã hiểu
                </button>
              </div>
            </div>
          ) : null}
          {resumeHint && !queueEnabled && queueStats.queued > 0 ? (
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-accent/30 bg-accent/10 px-4 py-3">
              <p className="text-sm">
                Còn <strong>{queueStats.queued}</strong> file chưa tải xong từ lần trước.
              </p>
              <button onClick={startQueue} className="btn-primary sm:h-9">
                <Play className="h-4 w-4" />
                Tiếp tục tải
              </button>
            </div>
          ) : null}
          {Object.keys(zips).length > 0 ? (
            <ul className="card divide-y divide-line">
              {Object.entries(zips).map(([batchId, zip]) => {
                const batchJobs = jobs.filter((job) => job.batchId === batchId);
                const done = batchJobs.filter((job) => job.status === "done").length;
                const failed = batchJobs.filter((job) => job.status === "error").length;
                const cancelled = batchJobs.filter((job) => job.status === "cancelled").length;
                const total = batchJobs.length - cancelled;
                const skipped = [
                  failed ? `${failed} lỗi` : "",
                  cancelled ? `${cancelled} đã hủy` : "",
                ].filter(Boolean).join(" · ");
                return (
                  <li key={batchId} className="flex items-center gap-3 p-3">
                    <span className="flex h-10 w-10 shrink-0 items-center justify-center overflow-hidden rounded-md bg-subtle text-muted">
                      {zip.status === "building" ? (
                        <Loader2 className="h-4 w-4 animate-spin" />
                      ) : batchJobs.length >= 4 ? (
                        <span className="grid h-full w-full grid-cols-2" aria-hidden="true">
                          {batchJobs.slice(0, 4).map((job) => (
                            <img
                              key={job.id}
                              src={listThumbFor(job.video.id) ?? job.video.thumbnail ?? ""}
                              alt=""
                              loading="lazy"
                              className="h-full w-full object-cover"
                            />
                          ))}
                        </span>
                      ) : (
                        <Archive className="h-4 w-4" />
                      )}
                    </span>
                    <div className="min-w-0 flex-1">
                      <p className="line-clamp-1 text-sm font-medium">
                        {zip.title}.zip
                      </p>
                      <p className="text-xs text-muted">
                        {zip.status === "waiting"
                          ? `Đã xong ${done}/${total} file${skipped ? ` · ${skipped}` : ""} · sẽ nén khi xong`
                          : zip.status === "building"
                            ? "Đang nén..."
                            : zip.status === "ready"
                              ? `${zip.count} file · ${formatBytes(zip.size)}${zip.parts ? ` · chia ${zip.parts.length} phần (giới hạn 4 GB/ZIP)` : ""}${skipped ? ` · không gồm ${skipped}` : ""}`
                              : zip.error}
                      </p>
                    </div>
                    {zip.status === "ready" && zip.url
                      ? (zip.parts ?? [{ url: zip.url, filename: zip.filename ?? "playlist.zip", size: zip.size ?? 0 }]).map(
                          (part, index, all) => (
                            <a key={part.url} href={part.url} download={part.filename} className="btn-outline">
                              <FileDown className="h-4 w-4" />
                              {all.length > 1 ? `Phần ${index + 1}` : "Lưu ZIP"}
                            </a>
                          ),
                        )
                      : null}
                    {(zip.status === "ready" || zip.status === "error") &&
                    done > 0 &&
                    (done !== zip.count || !zip.url) ? (
                      <button
                        onClick={() => void buildBatchZip(batchId)}
                        className="btn-outline"
                      >
                        <RefreshCcw className="h-4 w-4" />
                        Nén lại
                      </button>
                    ) : null}
                    {zip.status === "waiting" && done > 0 ? (
                      <button
                        onClick={() => void buildBatchZip(batchId)}
                        className="btn-ghost"
                        title="Nén ngay những file đã xong"
                      >
                        Nén ngay
                      </button>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          ) : null}
          {jobs.length > 0 ? (
            <>
              <Bar value={completedPercent} label="Tiến độ cả hàng đợi" />
              <ul className="card max-h-[560px] divide-y divide-line overflow-y-auto">
                {jobs.map((job) => (
                  <JobRow
                    key={job.id}
                    job={job}
                    onRemove={() => removeJob(job.id)}
                    onRetry={() => retryJob(job.id)}
                    onCancel={() => cancelJob(job.id)}
                  />
                ))}
              </ul>
            </>
          ) : null}
          {queueStats.done > 0 || Object.values(zips).some((zip) => zip.status === "ready") ? (
            <CopyGuide />
          ) : null}
        </section>

        <details className="group card">
          <summary className="flex cursor-pointer list-none items-center justify-between px-4 py-3">
            <span className="flex items-center gap-2 text-sm font-medium">
              <span
                className={`h-2 w-2 rounded-full ${warmStatus === "ready" ? "bg-ok" : warmStatus === "error" ? "bg-danger" : "bg-warn"}`}
              />
              Chẩn đoán kỹ thuật · {warmLabel(warmStatus)}
            </span>
            <ChevronDown className="h-4 w-4 text-muted transition group-open:rotate-180" />
          </summary>
          <div className="space-y-3 border-t border-line px-4 py-3">
            <p className="text-sm text-muted">{warmDetail}</p>
            {storage ? (
              <p className="text-sm text-muted">
                Bộ nhớ trình duyệt: {storage.files} file đã tải
                {storage.bytes > 0 ? ` (${formatBytes(storage.bytes)})` : ""} được giữ lại để không mất khi tải lại trang
                {storage.quotaBytes
                  ? `; hạn mức của trang khoảng ${formatBytes(storage.quotaBytes)}`
                  : ""}
                . Bấm Dọn ở hàng đợi để giải phóng.
              </p>
            ) : null}
            <ul className="divide-y divide-line rounded-md border border-line">
              {diagnostics.map((item) => (
                <li
                  key={item.id}
                  className="flex items-start justify-between gap-3 px-3 py-2"
                >
                  <div className="min-w-0">
                    <p className="text-sm font-medium">{item.label}</p>
                    <p className="break-all text-xs text-muted">{item.detail}</p>
                  </div>
                  <span className={`badge ${diagnosticClass(item.status)}`}>
                    {diagnosticLabel(item.status)}
                  </span>
                </li>
              ))}
            </ul>
            <button
              onClick={() => void runDiagnostics()}
              disabled={isCheckingDiagnostics}
              className="btn-outline"
            >
              {isCheckingDiagnostics ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <RefreshCcw className="h-4 w-4" />
              )}
              Kiểm tra hệ thống
            </button>
          </div>
        </details>
      </main>

      <div aria-live="polite" role="status" className="sr-only">
        {announcement}
      </div>

      <footer className="pb-10 text-center text-xs text-muted">
        Chỉ tải nội dung bạn có quyền sử dụng.
      </footer>

      {activeVideo && manualPick && (
        <div
          className="fixed inset-0 z-40 flex items-center justify-center bg-black/40 px-4"
          onClick={() => setActiveVideo(null)}
        >
          <div
            className="card w-full max-w-lg shadow-xl"
            onClick={(event) => event.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-3 border-b border-line p-4">
              <div className="min-w-0">
                <h2 className="font-semibold">Chọn chất lượng</h2>
                <p className="mt-0.5 line-clamp-1 text-sm text-muted">
                  {activeVideo.title}
                </p>
              </div>
              <button
                onClick={() => setActiveVideo(null)}
                className="icon-btn"
                aria-label="Đóng"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="space-y-4 p-4">
              <div className="grid grid-cols-2 gap-1 rounded-md bg-subtle p-1">
                {(["audio", "video"] as const).map((tab) => (
                  <button
                    key={tab}
                    onClick={() => {
                      setActiveTab(tab);
                      const best =
                        tab === "audio"
                          ? metadata?.audio_formats[0]
                          : metadata?.video_formats[0];
                      setSelectedChoice(
                        best
                          ? tab === "audio"
                            ? audioFormatChoice(best)
                            : videoFormatChoice(best)
                          : tab === "audio"
                            ? audioChoices[2]
                            : videoChoices[1],
                      );
                    }}
                    className={`inline-flex h-8 items-center justify-center gap-2 rounded text-sm font-medium transition ${activeTab === tab ? "bg-card shadow-sm" : "text-muted hover:text-fg"}`}
                  >
                    {tab === "audio" ? (
                      <Music2 className="h-4 w-4" />
                    ) : (
                      <Video className="h-4 w-4" />
                    )}
                    {tab === "audio" ? "Audio" : "Video"}
                  </button>
                ))}
              </div>

              {metadata ? (
                <div className="grid max-h-72 grid-cols-1 gap-2 overflow-y-auto sm:grid-cols-2">
                  {availableChoices.map((choice) => {
                    const label =
                      choice.label ??
                      (choice.mediaType === "audio"
                        ? choice.bitrate
                        : choice.resolution);
                    const selected =
                      choice.mediaType === selectedChoice.mediaType &&
                      choice.formatId === selectedChoice.formatId &&
                      choice.bitrate === selectedChoice.bitrate &&
                      choice.resolution === selectedChoice.resolution;
                    return (
                      <button
                        key={`${choice.mediaType}-${choice.formatId ?? label}`}
                        onClick={() => setSelectedChoice(choice)}
                        className={`rounded-md border px-3 py-2 text-left transition ${selected ? "border-fg bg-subtle" : "border-line hover:bg-subtle"}`}
                      >
                        <span className="block text-sm font-medium">{label}</span>
                        <span className="mt-0.5 block text-xs text-muted">
                          {choice.formatId
                            ? `${formatBytes(choice.filesize)}${choice.hasAudio ? "" : " · không audio"}`
                            : "Preset tự động"}
                        </span>
                      </button>
                    );
                  })}
                </div>
              ) : (
                <p className="flex items-center gap-2 text-sm text-muted">
                  <Loader2 className="h-4 w-4 animate-spin" />
                  Đang đọc danh sách định dạng...
                </p>
              )}
              {metadata ? (
                <p className="text-xs text-muted">{supportedSummary}</p>
              ) : null}

              <button
                disabled={!metadata}
                onClick={() => {
                  const added = addJob(activeVideo, selectedChoice, useOriginalFile);
                  setActiveVideo(null);
                  if (added) startQueue();
                }}
                className="btn-primary w-full"
              >
                <Download className="h-4 w-4" />
                Thêm & tải
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

const MANUAL_VALUE = "manual";

/** After the first finished file: where it is and how to get it onto a player. */
function CopyGuide() {
  return (
    <details className="group card">
      <summary className="flex cursor-pointer list-none items-center justify-between px-4 py-3 text-sm font-medium">
        Cách chép vào Walkman / điện thoại
        <ChevronDown className="h-4 w-4 text-muted transition group-open:rotate-180" />
      </summary>
      <div className="space-y-4 border-t border-line px-4 py-4 text-sm leading-6">
        <p className="text-muted">
          File nằm trong thư mục <strong className="text-fg">Tải về (Downloads)</strong> của trình
          duyệt. Trên Chrome/Edge bấm <kbd>Ctrl</kbd>+<kbd>J</kbd> để xem danh sách đã tải. Playlist
          là 1 file .zip: giải nén trước khi chép (chuột phải → Giải nén tất cả).
        </p>
        <div>
          <h3 className="font-semibold">Sony Walkman</h3>
          <ol className="mt-1 list-decimal space-y-1 pl-5 text-muted">
            <li>Cắm Walkman vào máy tính bằng cáp USB.</li>
            <li>
              Cách 1: mở <strong className="text-fg">Music Center for PC</strong>, thêm thư mục nhạc rồi
              chuyển sang Walkman.
            </li>
            <li>
              Cách 2: mở Walkman trong File Explorer, kéo thư mục nhạc vào thư mục{" "}
              <strong className="text-fg">MUSIC</strong>.
            </li>
            <li>Ngắt kết nối an toàn rồi rút cáp; Walkman tự cập nhật thư viện.</li>
          </ol>
          <p className="mt-1 text-warn">
            Walkman không phát file .opus. Dùng mức Cao cấp (.m4a) hoặc MP3.
          </p>
        </div>
        <div>
          <h3 className="font-semibold">iPhone</h3>
          <p className="mt-1 text-muted">
            Mở file .zip trong app <strong className="text-fg">Tệp</strong> để giải nén, nghe ngay
            trong app Tệp. Muốn đưa vào Apple Music thì đồng bộ từ máy tính (Finder trên Mac, app Apple
            Devices hoặc iTunes trên Windows); Apple Music chỉ nhận .m4a (AAC) hoặc MP3, không nhận .opus.
          </p>
        </div>
        <div>
          <h3 className="font-semibold">Android</h3>
          <p className="mt-1 text-muted">
            Chép thư mục vào bộ nhớ máy (thư mục Music) qua cáp USB, hoặc giải nén bằng app quản lý
            tệp trên máy. Phát bằng app nhạc bất kỳ; Android phát được cả .m4a, .mp3 và .opus.
          </p>
        </div>
      </div>
    </details>
  );
}

/**
 * First-visit quality picker: 3 cards as one radio group. Arrow keys move the
 * choice (saved, picker stays open); click, Enter or Space confirms and closes it.
 */
function QualityPicker({
  current,
  onSelect,
  onConfirm,
}: {
  current: Tier | null;
  onSelect: (tier: Tier) => void;
  onConfirm: (tier: Tier) => void;
}) {
  const refs = useRef<(HTMLButtonElement | null)[]>([]);
  const focusIndex = Math.max(0, TIERS.findIndex((t) => t.id === current));

  function onKeyDown(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    const step =
      event.key === "ArrowRight" || event.key === "ArrowDown"
        ? 1
        : event.key === "ArrowLeft" || event.key === "ArrowUp"
          ? -1
          : 0;
    if (step === 0) return;
    event.preventDefault();
    const next = (index + step + TIERS.length) % TIERS.length;
    refs.current[next]?.focus();
    onSelect(TIERS[next].id);
  }

  return (
    <div className="space-y-2">
      <p id="tier-heading" className="field-label">
        Bạn muốn tải ở mức nào?
      </p>
      <div role="radiogroup" aria-labelledby="tier-heading" className="grid gap-2 sm:grid-cols-3">
        {TIERS.map((tier, index) => {
          const checked = tier.id === current;
          return (
            <button
              key={tier.id}
              ref={(el) => {
                refs.current[index] = el;
              }}
              type="button"
              role="radio"
              aria-checked={checked}
              tabIndex={index === focusIndex ? 0 : -1}
              onClick={() => onConfirm(tier.id)}
              onKeyDown={(event) => onKeyDown(event, index)}
              className={`flex flex-col items-start gap-1 rounded-md border p-3 text-left transition hover:bg-subtle ${
                checked ? "border-accent ring-2 ring-accent/30" : "border-line"
              }`}
            >
              <span className="flex w-full items-center justify-between gap-2">
                <span className="text-sm font-semibold">{tier.name}</span>
                {checked ? <Check className="h-4 w-4 text-accent" aria-hidden="true" /> : null}
              </span>
              <span className="text-xs font-medium">{tier.format}</span>
              <span className="text-xs leading-5 text-muted">{tier.benefit}</span>
              <span className="mt-auto text-[11px] text-muted">{tier.size}</span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

function PresetSelect({
  id,
  value,
  manual,
  onChange,
  onManual,
}: {
  id?: string;
  value: DownloadChoice;
  manual?: boolean;
  onChange: (choice: DownloadChoice) => void;
  onManual?: () => void;
}) {
  return (
    <div className="relative">
      <select
        id={id}
        value={manual ? MANUAL_VALUE : presetKey(value)}
        onChange={(event) => {
          if (event.target.value === MANUAL_VALUE) {
            onManual?.();
            return;
          }
          const next = presetChoices.find(
            (choice) => presetKey(choice) === event.target.value,
          );
          if (next) onChange(next);
        }}
        className="field appearance-none pr-9"
      >
        <optgroup label="Âm thanh">
          {audioChoices.map((choice) => (
            <option key={presetKey(choice)} value={presetKey(choice)}>
              {choiceLabel(choice)}
            </option>
          ))}
        </optgroup>
        <optgroup label="Video">
          {videoChoices.map((choice) => (
            <option key={presetKey(choice)} value={presetKey(choice)}>
              {choiceLabel(choice)}
            </option>
          ))}
        </optgroup>
        {onManual ? (
          <option value={MANUAL_VALUE}>Chọn thủ công từng video...</option>
        ) : null}
      </select>
      <ChevronDown className="pointer-events-none absolute right-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted" />
    </div>
  );
}

function Toggle({
  checked,
  onChange,
  title,
  detail,
}: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  title: string;
  detail: string;
}) {
  return (
    <label className="flex cursor-pointer items-start justify-between gap-4">
      <span className="min-w-0">
        <span className="block text-sm font-medium">{title}</span>
        <span className="mt-0.5 block text-xs leading-5 text-muted">
          {detail}
        </span>
      </span>
      <input
        type="checkbox"
        role="switch"
        checked={checked}
        onChange={(event) => onChange(event.target.checked)}
        className="switch mt-0.5"
      />
    </label>
  );
}

function Bar({ value, label }: { value: number; label: string }) {
  const now = clampProgress(value);
  return (
    <div
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={now}
      className="h-1.5 w-full overflow-hidden rounded-full bg-subtle"
    >
      <div
        className="h-full rounded-full bg-accent transition-[width] duration-300"
        style={{ width: `${clampProgress(value)}%` }}
      />
    </div>
  );
}

/** 40x40 cover from YouTube (cropped from the 16:9 thumbnail); music icon if none. */
function JobCover({ job }: { job: CartJob }) {
  const [failed, setFailed] = useState(false);
  const src = listThumbFor(job.video.id) ?? job.video.thumbnail ?? undefined;
  if (!src || failed) {
    return (
      <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-md bg-subtle text-muted" aria-hidden="true">
        {job.choice.mediaType === "audio" ? <Music2 className="h-4 w-4" /> : <Video className="h-4 w-4" />}
      </span>
    );
  }
  return (
    <img
      src={src}
      alt=""
      loading="lazy"
      onError={() => setFailed(true)}
      className="h-10 w-10 shrink-0 rounded-md bg-subtle object-cover"
    />
  );
}

function JobRow({
  job,
  onRemove,
  onRetry,
  onCancel,
}: {
  job: CartJob;
  onRemove: () => void;
  onRetry: () => void;
  onCancel: () => void;
}) {
  const timing = getProgressTiming(job);
  const finished =
    job.status === "done" ||
    job.status === "error" ||
    job.status === "cancelled";
  const active =
    job.status === "preparing" ||
    job.status === "processing" ||
    job.status === "fallback";
  const canCancel = job.status === "queued" || active;
  const canRetry = job.status === "error" || job.status === "cancelled";
  const FormatIcon = job.choice.mediaType === "audio" ? Music2 : Video;

  return (
    <li className="space-y-2 p-3">
      <div className="flex items-start gap-3">
        <JobCover job={job} />
        <div className="min-w-0 flex-1">
          <p className="line-clamp-1 text-sm font-medium">
            {job.filePrefix ? (
              <span className="tabular-nums text-muted">{job.filePrefix}</span>
            ) : null}
            {job.video.title}
          </p>
          <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted">
            <span className={`badge ${statusClass(job.status)}`}>
              {statusLabel(job.status)}
            </span>
            <span className="inline-flex items-center gap-1">
              <FormatIcon className="h-3 w-3" />
              {jobChoiceLabel(job)}
            </span>
            {job.source ? (
              <span className="tabular-nums" title="Luồng âm thanh YouTube cung cấp">
                · {job.source}
              </span>
            ) : null}
            {job.playlistTitle ? (
              <span className="line-clamp-1 max-w-[16rem]">
                · {job.playlistTitle}
              </span>
            ) : null}
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {job.downloadUrl && job.filename ? (
            <a
              href={job.downloadUrl}
              download={job.filename}
              className="icon-btn"
              title="Lưu file"
              aria-label="Lưu file"
            >
              <FileDown className="h-4 w-4" />
            </a>
          ) : null}
          {canRetry ? (
            <button
              onClick={onRetry}
              className="icon-btn"
              title="Thử lại"
              aria-label="Thử lại"
            >
              <RefreshCcw className="h-4 w-4" />
            </button>
          ) : null}
          {canCancel ? (
            <button
              onClick={onCancel}
              className="icon-btn"
              title="Hủy"
              aria-label="Hủy"
            >
              <X className="h-4 w-4" />
            </button>
          ) : null}
          {finished ? (
            <button
              onClick={onRemove}
              className="icon-btn"
              title="Xóa khỏi danh sách"
              aria-label="Xóa khỏi danh sách"
            >
              <Trash2 className="h-4 w-4" />
            </button>
          ) : null}
        </div>
      </div>
      {active ? (
        <div className="space-y-1">
          <Bar value={job.progress} label={`Tiến độ: ${job.video.title}`} />
          <div className="flex justify-between gap-3 text-xs text-muted">
            <span className="line-clamp-1">
              {job.stage} · {phaseLabel(job.phase)}
            </span>
            <span className="shrink-0 tabular-nums">
              {job.progress}% · còn {timing.eta}
            </span>
          </div>
        </div>
      ) : null}
      {job.status === "queued" && (job.attempts ?? 1) > 1 ? (
        <p className="line-clamp-2 text-xs text-warn">
          {job.stage}: {job.detail}
        </p>
      ) : null}
      {job.status === "error" && job.error ? (
        <p className="text-xs text-danger">{job.error}</p>
      ) : null}
      {job.status === "done" && job.note ? (
        <p className="text-xs text-muted">{job.note}</p>
      ) : null}
    </li>
  );
}

async function fetchStreamBlob(
  streamUrl: string,
  onProgress: (progress: number) => void,
  signal?: AbortSignal,
  onReconnect?: (attempt: number, delayMs: number) => void,
): Promise<Blob> {
  const proxied = `${CORS_PROXY_URL.replace(/\/$/, "")}/?url=${encodeURIComponent(streamUrl)}`;
  // Range chunks: a plain GET of the whole stream is throttled by YouTube (~32 KB/s).
  const { parts, contentType } = await fetchInChunks(proxied, {
    signal,
    idleTimeoutMs: STREAM_IDLE_TIMEOUT_MS,
    onProgress: (percent) => onProgress(Math.round(percent)),
    // Lost connection: wait and resume from the last byte (up to 10 tries).
    retry: (fn) => withReconnect(fn, { signal, onAttempt: onReconnect }),
  });
  return new Blob(parts as BlobPart[], {
    type: contentType ?? "application/octet-stream",
  });
}

function getProgressTiming(job: Pick<CartJob, "startedAt" | "progress">) {
  if (!job.startedAt) return { elapsed: "--", eta: "--" };
  const elapsedSeconds = Math.max(
    1,
    Math.round((Date.now() - job.startedAt) / 1000),
  );
  if (job.progress <= 2 || job.progress >= 100) {
    return {
      elapsed: formatSeconds(elapsedSeconds),
      eta: job.progress >= 100 ? "0s" : "đang tính",
    };
  }
  const estimatedTotal = elapsedSeconds / (job.progress / 100);
  const remaining = Math.max(0, Math.round(estimatedTotal - elapsedSeconds));
  return {
    elapsed: formatSeconds(elapsedSeconds),
    eta: formatSeconds(remaining),
  };
}

function getQueueStats(jobs: CartJob[]) {
  return {
    queued: jobs.filter((job) => job.status === "queued").length,
    running: jobs.filter(
      (job) =>
        job.status === "preparing" ||
        job.status === "processing" ||
        job.status === "fallback",
    ).length,
    done: jobs.filter((job) => job.status === "done").length,
  };
}

function phaseLabel(phase: ProgressPhase) {
  const labels: Record<ProgressPhase, string> = {
    metadata: "Chuẩn bị",
    init: "Khởi động",
    download: "Tải",
    write: "Chuẩn bị",
    transcode: "Xử lý",
    package: "Hoàn tất",
    fallback: "File gốc",
    done: "Xong",
  };
  return labels[phase];
}

function phaseWaitHint(phase: ProgressPhase) {
  const hints: Record<ProgressPhase, string> = {
    metadata: "Đang lấy liên kết tải từ YouTube.",
    init: "Đang khởi động bộ chuyển đổi.",
    download: "Đang tải từ YouTube.",
    write: "Đang chuẩn bị file.",
    transcode: "Đang xử lý ngay trên máy bạn.",
    package: "Đang hoàn tất file.",
    fallback: "Đang tải nguyên file gốc.",
    done: "Đã xử lý xong.",
  };
  return hints[phase];
}

function statusLabel(status: JobStatus) {
  const labels: Record<JobStatus, string> = {
    queued: "Chờ",
    preparing: "Chuẩn bị",
    processing: "Đang chạy",
    fallback: "File gốc",
    done: "Xong",
    cancelled: "Đã hủy",
    error: "Lỗi",
  };
  return labels[status];
}

function statusClass(status: JobStatus) {
  const classes: Record<JobStatus, string> = {
    queued: "bg-subtle text-muted",
    preparing: "bg-warn/15 text-warn",
    processing: "bg-accent/15 text-accent",
    fallback: "bg-warn/15 text-warn",
    done: "bg-ok/15 text-ok",
    cancelled: "bg-subtle text-muted",
    error: "bg-danger/15 text-danger",
  };
  return classes[status];
}

function warmLabel(status: WarmStatus) {
  const labels: Record<WarmStatus, string> = {
    idle: "Bộ chuyển đổi chờ",
    warming: "Bộ chuyển đổi đang khởi động",
    ready: "Bộ chuyển đổi sẵn sàng",
    error: "Bộ chuyển đổi lỗi",
  };
  return labels[status];
}

function diagnosticLabel(status: DiagnosticItem["status"]) {
  const labels: Record<DiagnosticItem["status"], string> = {
    idle: "Chưa chạy",
    checking: "Đang kiểm",
    ok: "OK",
    warning: "Cảnh báo",
    error: "Lỗi",
  };
  return labels[status];
}

function diagnosticClass(status: DiagnosticItem["status"]) {
  const classes: Record<DiagnosticItem["status"], string> = {
    idle: "bg-subtle text-muted",
    checking: "bg-accent/15 text-accent",
    ok: "bg-ok/15 text-ok",
    warning: "bg-warn/15 text-warn",
    error: "bg-danger/15 text-danger",
  };
  return classes[status];
}

function initialDiagnostics(): DiagnosticItem[] {
  return [
    {
      id: "api-url",
      label: "API base URL",
      status: "idle",
      detail: API_BASE_URL,
    },
    {
      id: "worker-url",
      label: "CORS Worker URL",
      status: "idle",
      detail: CORS_PROXY_URL,
    },
    {
      id: "isolation",
      label: "Cross-origin isolation",
      status: "idle",
      detail: "Chưa kiểm tra.",
    },
    {
      id: "backend",
      label: "Backend /health",
      status: "idle",
      detail: "Chưa kiểm tra.",
    },
    {
      id: "ffmpeg-wasm",
      label: "FFmpeg wasm",
      status: "idle",
      detail: "Chưa kiểm tra.",
    },
    {
      id: "worker-cors",
      label: "Worker CORS",
      status: "idle",
      detail: "Chưa kiểm tra.",
    },
  ];
}

async function checkHealthDiagnostic(): Promise<DiagnosticItem> {
  try {
    const health = await checkBackendHealth();
    return {
      id: "backend",
      label: "Backend /health",
      status: health.status === "ok" ? "ok" : "warning",
      detail: `Backend trả về status=${health.status}.`,
    };
  } catch (error) {
    return {
      id: "backend",
      label: "Backend /health",
      status: "error",
      detail:
        error instanceof Error
          ? error.message
          : "Không gọi được backend /health.",
    };
  }
}

async function checkAssetDiagnostic(
  path: string,
  label: string,
): Promise<DiagnosticItem> {
  try {
    const response = await fetch(path, { method: "HEAD" });
    const contentType = response.headers.get("content-type") ?? "";
    return {
      id: "ffmpeg-wasm",
      label,
      status:
        response.ok && contentType.includes("application/wasm")
          ? "ok"
          : "warning",
      detail: `${response.status} ${contentType || "không có content-type"}`,
    };
  } catch (error) {
    return {
      id: "ffmpeg-wasm",
      label,
      status: "error",
      detail:
        error instanceof Error
          ? error.message
          : "Không kiểm tra được asset FFmpeg.",
    };
  }
}

async function checkWorkerDiagnostic(): Promise<DiagnosticItem> {
  if (!CORS_PROXY_URL) {
    return {
      id: "worker-cors",
      label: "Worker CORS",
      status: "error",
      detail: "Chưa cấu hình Worker URL.",
    };
  }
  try {
    const url = `${CORS_PROXY_URL.replace(/\/$/, "")}/?url=${encodeURIComponent("https://www.youtube.com/")}`;
    const response = await fetch(url, { method: "HEAD" });
    return {
      id: "worker-cors",
      label: "Worker CORS",
      status: response.ok || response.status < 500 ? "ok" : "warning",
      detail: `Worker trả về HTTP ${response.status}.`,
    };
  } catch (error) {
    return {
      id: "worker-cors",
      label: "Worker CORS",
      status: "warning",
      detail:
        error instanceof Error
          ? error.message
          : "Không gọi được Worker. Hãy kiểm tra VITE_CORS_PROXY_URL.",
    };
  }
}

function choiceLabel(choice: DownloadChoice) {
  if (choice.label) return choice.label;
  return choice.mediaType === "audio"
    ? `MP3 ${choice.bitrate ?? "128k"}`
    : `MP4 ${choice.resolution ?? "720p"}`;
}

function jobChoiceLabel(job: CartJob) {
  return job.useOriginal
    ? `Gốc ${job.choice.mediaType === "audio" ? "audio" : "video"}`
    : choiceLabel(job.choice);
}

function formatSeconds(totalSeconds: number) {
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return seconds ? `${minutes}m ${seconds}s` : `${minutes}m`;
}

function clampProgress(progress: number) {
  return Math.max(0, Math.min(100, Math.round(progress)));
}

function detectRecommendedWorkers() {
  const cores = navigator.hardwareConcurrency || 4;
  const memory =
    "deviceMemory" in navigator
      ? Number(
          (navigator as Navigator & { deviceMemory?: number }).deviceMemory,
        )
      : 4;

  if (cores >= 12 && memory >= 12) return 3;
  if (cores >= 8 && memory >= 8) return 2;
  return 1;
}

function makeJob(
  video: SearchItem,
  choice: DownloadChoice,
  useOriginal: boolean,
  extra: Pick<
    CartJob,
    "filePrefix" | "playlistTitle" | "trackNumber" | "trackTotal" | "batchId" | "zipBatch"
  > = {},
): CartJob {
  return {
    id: `${video.id}-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    video,
    choice,
    useOriginal,
    ...extra,
    status: "queued",
    stage: "Đang chờ",
    detail: "Đã thêm vào hàng đợi. Bấm Bắt đầu để xử lý.",
    phase: "metadata",
    progress: 0,
  };
}

function looksLikeUrl(value: string) {
  return value.startsWith("http://") || value.startsWith("https://");
}

function triggerBrowserDownload(url: string, filename: string) {
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.rel = "noopener";
  anchor.style.display = "none";
  document.body.appendChild(anchor);
  anchor.click();
  window.setTimeout(() => {
    anchor.remove();
  }, 1000);
}

function loadSavedJobs(): CartJob[] {
  try {
    const raw = window.localStorage.getItem(JOB_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as CartJob[];
    if (!Array.isArray(parsed)) return [];
    return parsed.map((job) => {
      if (
        job.status === "preparing" ||
        job.status === "processing" ||
        job.status === "fallback"
      ) {
        return {
          ...job,
          status: "queued",
          stage: "Đã khôi phục",
          detail:
            "Trang vừa được tải lại. Job được đưa về hàng chờ để xử lý lại.",
          phase: "metadata",
          progress: 0,
          startedAt: undefined,
          updatedAt: undefined,
          downloadUrl: undefined,
        };
      }
      return { ...job, downloadUrl: undefined };
    });
  } catch {
    return [];
  }
}

function loadSavedZips(): Record<string, ZipBatch> {
  try {
    const parsed = JSON.parse(
      window.localStorage.getItem(ZIP_STORAGE_KEY) ?? "{}",
    ) as Record<string, ZipBatch>;
    return Object.fromEntries(
      Object.entries(parsed).map(([id, zip]) => [
        id,
        {
          ...zip,
          url: undefined,
          parts: undefined,
          // A ZIP interrupted mid-build is rebuilt once its files are restored.
          status: zip.status === "building" ? "waiting" : zip.status,
        },
      ]),
    );
  } catch {
    return {};
  }
}

function requestDoneNotifications() {
  try {
    if ("Notification" in window && Notification.permission === "default") {
      void Notification.requestPermission().catch(() => undefined);
    }
  } catch {
    // Notifications are optional.
  }
}

/** System notification, only when the user is looking elsewhere and allowed it. */
function notifyDone(title: string, body: string) {
  try {
    if (!("Notification" in window) || Notification.permission !== "granted" || !document.hidden) return;
    new Notification(title, { body, icon: "/pb-logo.png", tag: "pb-media-fetch-done" });
  } catch {
    // Notifications are optional.
  }
}

function revokeZipUrls(zip: ZipBatch) {
  if (zip.url) URL.revokeObjectURL(zip.url);
  zip.parts?.forEach((part) => {
    if (part.url !== zip.url) URL.revokeObjectURL(part.url);
  });
}

function saveZips(zips: Record<string, ZipBatch>) {
  try {
    const serializable = Object.fromEntries(
      Object.entries(zips).map(([id, { url: _url, parts: _parts, ...zip }]) => [id, zip]),
    );
    window.localStorage.setItem(ZIP_STORAGE_KEY, JSON.stringify(serializable));
  } catch {
    // ZIP state stays in memory only.
  }
}

function saveJobs(jobs: CartJob[]) {
  try {
    const serializable = jobs.map(
      ({ downloadUrl: _downloadUrl, ...job }) => job,
    );
    window.localStorage.setItem(JOB_STORAGE_KEY, JSON.stringify(serializable));
  } catch {
    // Queue still works in memory when localStorage is unavailable.
  }
}
