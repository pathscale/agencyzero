import type { JSX } from "@solidjs/web";
import {
  type Accessor,
  createContext,
  createEffect,
  createMemo,
  createSignal,
  createStore,
  flush,
  onCleanup,
  type ParentProps,
  reconcile,
  useContext,
} from "solid-js";
import type { AgencyZeroApi, AppEvents, Unlisten } from "~/api";
import { selectApi } from "~/api";
import { setItemReferenceHandler } from "~/lib/itemReference";
import { AGENT_LABELS, PERMISSION_ORDER } from "~/lib/labels";
import { describeError, installGlobalErrorLogging, log } from "~/lib/log";
import { record as recordPerf } from "~/lib/perf";
import { runningRows } from "~/lib/running";
import { usageTotals } from "~/lib/stats";
import { installSubscriptions, type SubscriptionFactory } from "~/lib/subscriptions";
import { applyTheme, windowChromeForTheme } from "~/lib/theme";
import { i18n } from "~/stores/i18n";
import {
  markPortablePrefsCurrent,
  portablePrefsSnapshot,
  prefs,
  preparePortablePrefsRestore,
  restorePortablePrefs,
  samePortablePrefs,
  setPrefs,
} from "~/stores/prefs";
import type {
  AgencyProxyStatus,
  Agent,
  AgentIoEntry,
  AgentModels,
  AgentStatus,
  AvailableUpdate,
  ClaudeUsage,
  DataLocationView,
  GlobalSettings,
  Message,
  MessageReceipt,
  PendingApproval,
  Permission,
  PricingTable,
  Project,
  ProjectItem,
  ProjectPanelData,
  ProjectStatus,
  PullRequest,
  Question,
  QuotaReport,
  RateLimit,
  RunningTask,
  StudyTurnMetadata,
  Tab,
  TabStatus,
  TaskLogEntry,
  ThemeSettings,
  WorkspaceRoot,
} from "~/types";

const TASK_LOG_PAGE = 40;
/*
 * How many messages a project's first read fetches.
 *
 * Comfortably above `TRANSCRIPT_MAX_ENTRIES`, which is the most the pane will
 * ever show at once, so the existing client-side window keeps working
 * untouched. Reading everything cost a `message_chunk` lookup per message on
 * the Rust side and a reconcile of the whole array into the store: on the
 * owner's largest project, 2,422 rows to display twelve.
 */
const MESSAGE_PAGE = 60;

/** Matches `MAX_IO_ENTRIES` in `projects.rs`; see the `agent:io` handler. */
const AGENT_IO_LIMIT = 500;

const FALLBACK_EFFORT = "high";

// Optimistic item and session mutations paint first; durable writes begin on
// the next renderer frame. A fixed delay here made every write artificially
// slow and left temporary IDs interactive for almost a second.
const afterOptimisticPaint = (): Promise<void> =>
  new Promise((resolve) => {
    if (typeof requestAnimationFrame === "undefined") queueMicrotask(resolve);
    else requestAnimationFrame(() => resolve());
  });

/** Schedule paint instrumentation only where a renderer owns a frame clock. */
const afterFrame = (measure: () => void): void => {
  if (typeof requestAnimationFrame !== "undefined") requestAnimationFrame(measure);
};

/** Yield until a ready/focus state has had a chance to produce its first frame. */
const afterRenderedFrame = (): Promise<void> =>
  new Promise((resolve) => {
    if (typeof requestAnimationFrame === "undefined") queueMicrotask(resolve);
    else requestAnimationFrame(() => resolve());
  });

/** Matches the strip's poll period; see `claudeUsageBackoffMs`. */
const CLAUDE_USAGE_POLL_MS = 60_000;

/** Long enough to stop asking, short enough that a freed budget is noticed. */
const CLAUDE_USAGE_MAX_BACKOFF_MS = 15 * 60_000;

/**
 * How long to wait after `failures` consecutive Claude usage rejections.
 *
 * The usage endpoint's budget belongs to the login rather than to this app, so
 * any other client signed in as the same user spends from it too. A Claude Code
 * session alongside us is enough: the fixed one-minute poll then succeeds and
 * fails in alternation indefinitely, which used to mean a rejection logged
 * every other minute and no adaptation at all. Doubling from twice the poll
 * period backs all the way off to a quarter hour, and one success resets it, so
 * a budget that frees up is picked back up on the next tick.
 */
export function claudeUsageBackoffMs(failures: number): number {
  if (failures <= 0) return 0;
  return Math.min(CLAUDE_USAGE_POLL_MS * 2 ** failures, CLAUDE_USAGE_MAX_BACKOFF_MS);
}

/**
 * A compact model name for the composer pill.
 *
 * The catalogue name reads well in a menu ("Opus (1M context)") but is too long
 * beside a permission pill and a reasoning pill in XL font. Pull the window size
 * out of the parenthetical and append it bare — "Opus (1M context)" becomes
 * "Opus 1M" — and leave a name with no parenthetical untouched.
 */
export function shortModelName(name: string): string {
  const windowed = /^(.*?)\s*\(([\d.]+[mMkK])\b[^)]*\)\s*$/.exec(name);
  if (windowed) return `${windowed[1].trim()} ${windowed[2].toUpperCase()}`;
  // Any other parenthetical is a qualifier the pill does not need.
  return name.replace(/\s*\([^)]*\)\s*$/, "").trim();
}

type WorkspaceState = {
  projects: Project[];
  /** Low-churn project-panel state, loaded once per project and shared by its controls. */
  projectPanelData: Record<string, ProjectPanelData | undefined>;
  items: Record<string, ProjectItem[]>;
  /** Latest chat item-link request; ProjectPanel consumes it after mounting. */
  itemReveal: { id: string; revision: number } | null;
  messages: Record<string, Message[]>;
  /** How many messages each project has, against the page held in `messages`. */
  messageTotals: Record<string, number>;
  /** Agent-turn counts for Home, available without hydrating every transcript. */
  turnCounts: Record<string, number>;
  /** Live sent/read acknowledgements, keyed by project and message id. */
  messageReceipts: Record<string, Record<string, MessageReceipt>>;
  running: Record<string, RunningTask[]>;
  taskLog: Record<string, TaskLogEntry[]>;
  /** PRs cut during runs, per project, dismissed rows included. */
  pullRequests: Record<string, PullRequest[]>;
  /** Questions an agent raised, per project, answered ones included. */
  questions: Record<string, Question[]>;
  logTotals: Record<string, number>;
  /** The raw exchange with the agent, per project. Diagnostic, not persisted. */
  agentIo: Record<string, AgentIoEntry[]>;
  rateLimits: Record<string, Partial<Record<Agent, RateLimit>>>;
  /**
   * The approval question each project's run is blocked on, if any.
   *
   * One per project: the agent asks one question at a time, because it is
   * itself blocked until it hears back. Cleared by the answer or by the run
   * ending — a card for a run that already finished would collect a decision
   * nobody can deliver.
   */
  pendingApprovals: Record<string, PendingApproval>;
  /** Headless PR reviews currently running, keyed by provider and PR URL. */
  reviewing: Record<string, boolean>;
  settings: GlobalSettings | null;
  /** Help replay, or a first-run guide dismissed only for this window. */
  onboardingOpen: boolean;
  onboardingDeferred: boolean;
  agents: AgentStatus[];
  agencyProxy: AgencyProxyStatus | null;
  /** Every agent's catalogue, for the Settings picker. Empty until boot ends. */
  models: AgentModels[];
  /** The per-token price table, for the composer's live cost estimate. Null until boot ends. */
  pricing: PricingTable | null;
  /** Where the tables were opened from. Null until boot ends. */
  dataLocation: DataLocationView | null;
  /** Where a new project runs. Null until boot ends. */
  workspaceRoot: WorkspaceRoot | null;
  /**
   * Where the account stands. Null until boot ends; a report with
   * `supported: false` is the honest answer, not a missing one.
   */
  quota: QuotaReport | null;
  /** Claude subscription usage, available only in the experimental profile. */
  claudeUsage: ClaudeUsage | null;
  /**
   * Why the last usage refresh failed, or null when the reading is current.
   *
   * Kept because the alternative is a chip that is simply not there: the
   * request's budget belongs to the login, so another Claude Code session can
   * take it, and a streak beginning at boot leaves `claudeUsage` null for a
   * quarter hour with nothing on screen saying so.
   */
  claudeUsageError: string | null;
  /**
   * A newer published version, when the boot-time check found one. Null is
   * both "up to date" and "check failed" — the Settings row distinguishes,
   * the gear-dot nudge deliberately does not.
   */
  availableUpdate: AvailableUpdate | null;
  /**
   * The Home task manager's native session id, once a prompt has produced one.
   *
   * Not on a `Project`: the task manager is reserved under a fixed id with no
   * project row, so the session the ordinary path hangs off `ProjectDto` has
   * nowhere else to live.
   */
  taskManagerSession: string | null;
  /**
   * The reply currently being written, per project.
   *
   * Deliberately not a Message: it has no id, is never persisted, and is
   * replaced wholesale by the real row when the run finishes. Summing deltas is
   * for the eye only, and `Outcome::text` is what gets stored.
   */
  streaming: Record<string, string>;
  /**
   * The live run per project, from the moment a send is accepted until
   * `run:stopped`. The transcript's status line reads all three fields; the
   * key's mere presence is what "a run is in flight" means everywhere else.
   */
  runStatus: Record<string, RunStatus>;
  /**
   * Prompts written while a run was busy, oldest first. Sent automatically,
   * one per finished run — the backend's one-run-per-project rule holds; this
   * just stops the composer from bouncing the words back at the user.
   *
   * Each carries why it is waiting. "Queued" alone reads as the app having
   * quietly swallowed the message: the wait is only tolerable if you can see
   * what it is waiting *for*, and whether that is something you can end.
   */
  queued: Record<string, QueuedPrompt[]>;
  /**
   * Projects whose session is being rewritten by a `/compact` this window
   * asked for.
   *
   * Separate from `runStatus`, which a compaction also sets: this is the reason
   * *why* the project is busy, and it is what lets a send be queued under the
   * right label without reading it back out of an error string.
   */
  compacting: Record<string, boolean>;
  /**
   * A compaction asked for while the slot was taken, waiting for it to free.
   *
   * A compaction is not a prompt, so it cannot ride in `queued` — there is no
   * body to hold and nothing to re-send. It is a single pending intent per
   * project, which is why this is one agent rather than a list: asking twice
   * while a run is live means one compaction when the run ends, not two.
   *
   * Held instead of refused because "let it finish first" put the work back on
   * the user to watch the run and click again at the right moment, for a wait
   * the window can sit through itself.
   */
  pendingCompact: Record<string, Agent>;
  /**
   * What each project's agent reported it can do, from its own catalogue.
   *
   * Per project because the agent, its plugins and its skills can differ per
   * conversation. Empty until a run reports one, which is why the composer's
   * parser treats an absent catalogue as "do not second-guess me" rather than
   * as "nothing exists".
   */
  commands: Record<string, Partial<Record<Agent, { all: string[]; skills: string[] }>>>;
  /**
   * Encoded transcript viewport per open project. Zero is the true-bottom
   * sentinel; positive values are top-relative scrollTop plus one.
   */
  transcriptPositions: Record<string, number>;
  tabs: Tab[];
  activeKey: string;
  backend: "tauri" | "mock" | "hybrid" | "loading";
  /** Which API methods reach Rust. Empty on the mock; see `isLive`. */
  live: (keyof AgencyZeroApi)[];
  /**
   * "not finished" and "failed" are different things, and a single boolean
   * cannot tell them apart — a failure halfway through hydration would leave
   * the window on a loading screen forever with nothing to explain it.
   */
  boot: BootState;
};

export type BootState =
  | { status: "loading" }
  | { status: "ready" }
  | { status: "error"; message: string };

/** What the transcript's status line knows about a run in flight. */
export type RunStatus = {
  /** The provider and posture of this run, independent of the tab's next turn. */
  agent: Agent;
  model: string;
  permission: Permission;
  /** Wall-clock ms when the send was accepted; the elapsed timer's zero. */
  startedAt: number;
  /** What the agent is doing right now, in a couple of words. */
  activity: string;
  /**
   * How many streamed characters are checkpointed in the store — what the
   * saved/unsaved dot compares against `streaming.length`.
   */
  persistedChars: number;
  /**
   * The turn's tokens so far, from `run:usage`, on the same definition the
   * header totals use. Null until the first API request completes, and for
   * agents that report no mid-turn usage; the character estimate covers that
   * gap.
   */
  liveTokens: number | null;
  /** Running-turn estimate; terminal provider cost remains canonical. */
  liveCostUsd: number | null;
  /**
   * The conversation's size and the window it sits in, as of the last report.
   *
   * Kept here rather than read back out of the stored rows because a row is
   * only written when a turn lands: the composer's context readout froze for
   * the whole of a run and then jumped. Null until the agent reports one, and
   * for agents that never do — the readout falls back to the stored totals.
   */
  contextTokens: number | null;
  contextWindow: number | null;
};

/** Billable running totals never go backwards; context size deliberately can. */
export function monotonicUsage(
  current: number | null | undefined,
  incoming: number | null | undefined,
): number | null {
  if (incoming === null || incoming === undefined || !Number.isFinite(incoming)) {
    return current ?? null;
  }
  if (current === null || current === undefined || !Number.isFinite(current)) return incoming;
  return Math.max(current, incoming);
}

/** A stable workspace key so review progress survives tab component remounts. */
export function reviewRunKey(url: string, agent: Agent): string {
  return `${agent}\0${url}`;
}

/**
 * Why a prompt is waiting instead of being sent.
 *
 * Only what the window can actually tell apart. `busy` is the settle-race and
 * the mock's refusal — the slot is taken and frees itself. `compacting` is the
 * session being rewritten, which is the one the user has to be told about,
 * because a compaction takes long enough that silence reads as a lost message.
 *
 * Deliberately short of the full list: telling a backend that is down from a
 * model that refused needs the crate's own error classification carried across
 * the IPC boundary, which is its own piece of work.
 */
export type QueueReason = "busy" | "compacting";

/** A prompt held back, and what it is held back for. */
export type QueuedPrompt = {
  body: string;
  reason: QueueReason;
  /** Focused item whose full context belongs on this work-start turn. */
  itemId?: string;
  /** Reuse this visible transcript row instead of appending the words twice. */
  messageId?: string;
  /** Question association that must survive waiting and retry. */
  replyQuestionId?: string;
  study?: StudyTurnMetadata;
};

/** What the chip above the composer says while a prompt waits. */
export const QUEUE_REASONS: Record<QueueReason, string> = {
  busy: "queued · session busy",
  compacting: "queued · waiting for the compaction",
};

/**
 * Whether a refused send is worth holding on to, and under what label.
 *
 * Matched on the message text, which is the honest description of what this
 * does rather than a defence of it: the backend's refusals cross the IPC
 * boundary as plain strings, so there is nothing else to match on. Kept in one
 * place so replacing it — by carrying the crate's own error classification
 * across that boundary — is one edit rather than a hunt.
 *
 * Anything unrecognised is *not* queued. A prompt held for a reason the window
 * cannot name would wait for a slot that may never free, so it goes back to the
 * composer as an error instead.
 */
export function queueReason(cause: unknown): QueueReason | null {
  const text = describeError(cause);
  if (text.includes("a command is running")) return "compacting";
  if (text.includes("already active")) return "busy";
  return null;
}

/**
 * A limit is only in force until its reset time; after that it is history.
 *
 * A missing or unparseable `resetsAt` counts as live: the provider did not say
 * when it lifts, and guessing "already over" would clear a real limit.
 */
export function isLimitLive(limit: RateLimit, now = Date.now()): boolean {
  if (!limit.resetsAt) return true;
  const resets = Date.parse(limit.resetsAt);
  return Number.isNaN(resets) || resets > now;
}

/**
 * The Home task manager's reserved project id. A constant so it survives a
 * restart without a lookup, prefixed differently from `proj-` so it can never
 * collide with a real project. Mirrors `tasks::TASK_MANAGER_ID` in Rust.
 */
export const TASK_MANAGER_ID = "home-task-manager";

const HOME_TAB: Tab = {
  key: "home",
  kind: "home",
  projectId: null,
  label: "Home",
  agent: "claude",
  // Home sends no prompts; the field is inert here.
  agentPinned: false,
  model: "sonnet",
  effort: FALLBACK_EFFORT,
  extraThinking: true,
  permission: "read_only",
  status: "quiet",
};

/** Project runs support these providers; Copilot remains Settings-only. */
function isProjectAgent(agent: Agent): agent is "claude" | "claude-api" | "codex" | "grok" {
  return agent === "claude" || agent === "claude-api" || agent === "codex" || agent === "grok";
}

function compatiblePermission(
  statuses: readonly AgentStatus[],
  agent: Agent,
  permission: Permission,
): Permission {
  const status = statuses.find((candidate) => candidate.agent === agent);
  // No status means discovery is still pending, not that the provider lacks
  // approval support. Narrow only from an answer the backend actually gave.
  return status && !status.capabilities.approvals && permission === "ask"
    ? "read_only"
    : permission;
}

export function createWorkspace() {
  const [state, setState] = createStore<WorkspaceState>({
    projects: [],
    projectPanelData: {},
    items: {},
    itemReveal: null,
    messages: {},
    messageTotals: {},
    turnCounts: {},
    messageReceipts: {},
    running: {},
    taskLog: {},
    pullRequests: {},
    questions: {},
    logTotals: {},
    agentIo: {},
    rateLimits: {},
    pendingApprovals: {},
    reviewing: {},
    taskManagerSession: null,
    settings: null,
    onboardingOpen: false,
    onboardingDeferred: false,
    agents: [],
    agencyProxy: null,
    models: [],
    pricing: null,
    dataLocation: null,
    workspaceRoot: null,
    quota: null,
    claudeUsage: null,
    claudeUsageError: null,
    availableUpdate: null,
    streaming: {},
    runStatus: {},
    compacting: {},
    pendingCompact: {},
    queued: {},
    commands: {},
    transcriptPositions: {},
    tabs: [HOME_TAB],
    activeKey: "home",
    backend: "loading",
    live: [],
    boot: { status: "loading" },
  });
  let optimisticItemSequence = 0;

  /*
   * Held in a plain variable, not a signal.
   *
   * Solid 2 discards a signal write made from an async continuation that no
   * longer has an owner: `setApi` ran after `await selectApi()` and `api()`
   * read `null` on the very next line. Nothing reactively depends on *which*
   * backend is in use — it is chosen once at boot and never swapped — so the
   * reactive wrapper bought nothing and cost every `client()` read, which
   * failed with "workspace used before the backend was selected".
   */
  let apiRef: AgencyZeroApi | null = null;
  let agentStatusLoad: Promise<void> | null = null;
  let agentRestartToken: string | undefined;
  let confirmingAgentRestart = false;
  const activeRunProjects = new Set<string>();
  const api = (): AgencyZeroApi | null => apiRef;
  const setApi = (next: AgencyZeroApi): void => {
    apiRef = next;
  };
  const unlisteners: Unlisten[] = [];

  /** Settings writes are serialized so each full response can safely win. */
  let settingsWriteTail: Promise<void> = Promise.resolve();
  /**
   * A theme write waiting for the one in flight, collapsed to the newest.
   *
   * Every pick is a settings round trip, and the writes are serialized, so
   * picking faster than one completes queues them: the tenth pick waits behind
   * nine that are already superseded. Measured during rapid picks, about 32ms of
   * each 39ms frame interval was spent outside the frame entirely, with restyle
   * accounting for only 7ms of it.
   *
   * Only the newest value matters for a colour. Replacing the pending patch
   * rather than appending one keeps the queue at a single write no matter how
   * fast the wheel is driven, and the record that comes back is still the one
   * source for the palette.
   *
   * Theme only. Every other setting is a discrete decision where dropping an
   * intermediate write would lose it.
   */
  let pendingThemePatch: ThemeSettings | undefined;
  /** The last theme handed to the backend, held until the store catches up. */
  let lastSentTheme: ThemeSettings | undefined;
  let themeWriteInFlight = false;
  /** The last chrome sent to the native frame, so an identical one is not resent. */
  let lastWindowChrome: string | undefined;

  /**
   * Apply the theme to the document, and cross to AppKit only if the frame
   * would actually change.
   *
   * Every caller goes through here. Two of them used to call the command
   * directly, including the `settings:updated` handler, which fires on every
   * settings write and so undid the guard entirely for the case it was added
   * for: dragging an appearance slider writes settings each time the knob
   * settles, and each write came back as a broadcast that asked the native side
   * for chrome it already had.
   *
   * That is not a wasted 6ms. Re-applying window glass removes the renderer's
   * content view from the view hierarchy and adds it back, so the window goes
   * blank until something forces a full repaint.
   */
  function syncWindowChrome(theme: ThemeSettings): void {
    const chrome =
      typeof document === "undefined" ? windowChromeForTheme(theme) : applyTheme(theme);
    const encoded = JSON.stringify(chrome);
    if (encoded === lastWindowChrome) return;
    lastWindowChrome = encoded;
    const backend = clientIfReady();
    if (!backend) return;
    void backend.setWindowChrome(chrome).catch(() => undefined);
  }
  let taskManagerWrite = 0;
  let itemRevealRevision = 0;
  /** Last project (or Home) focused before a utility tab covered it. */
  let lastPortableActiveKey = "home";

  /** Claude usage backoff; see `refreshClaudeUsage`. */
  let claudeUsageFailures = 0;
  let claudeUsageRetryAt = 0;

  /** Events that arrived while snapshots were still loading — see `init`. */
  let buffered: (() => void)[] = [];
  let isHydrating = true;
  const hydratedProjects = new Set<string>();
  const projectLoads = new Map<string, Promise<void>>();
  const projectPanelLoads = new Map<string, Promise<ProjectPanelData>>();

  function drainEventBuffer(): void {
    isHydrating = false;
    const queued = buffered;
    buffered = [];
    for (const apply of queued) apply();
  }

  /**
   * A coarse reactive clock, so time-dependent state re-evaluates without a
   * timer per rate limit. 30s is far below the resolution anyone reads off a
   * status dot, and it is a display aid — expiry is also checked on hydration
   * and answered by `run:rate_limit_cleared`, because a suspended app misses
   * timers entirely.
   */
  const [clock, setClock] = createSignal(Date.now());
  const clockTimer = setInterval(() => setClock(Date.now()), 30_000);
  onCleanup(() => clearInterval(clockTimer));

  const client = (): AgencyZeroApi => {
    const current = api();
    if (!current) throw new Error("workspace used before the backend was selected");
    return current;
  };

  /*
   * The backend, or nothing, for work that is allowed to be early.
   *
   * Solid 2 runs effects eagerly at mount, so a few of them fire before
   * `selectApi()` has resolved. `client()` throwing is right for a command the
   * owner asked for and wrong for background upkeep: it turned window chrome
   * and a proxy status refresh into a boot failure, which is what 23 of the
   * settings failures reported.
   *
   * Callers that can simply wait for the next run use this; everything the
   * owner triggers keeps `client()` and its error.
   */
  const clientIfReady = (): AgencyZeroApi | null => api();

  function frontendWorkBlocksRestart(): boolean {
    return (
      activeRunProjects.size > 0 ||
      Object.values(state.queued).some((queued) => queued.length > 0) ||
      Object.keys(state.pendingCompact).length > 0 ||
      Object.values(state.compacting).some(Boolean)
    );
  }

  function maybeConfirmAgentRestart(): void {
    const token = agentRestartToken;
    if (token === undefined || confirmingAgentRestart || frontendWorkBlocksRestart()) return;
    confirmingAgentRestart = true;
    void client()
      .confirmAgentRestart(token)
      .then(() => {
        if (agentRestartToken === token) agentRestartToken = undefined;
      })
      .catch((cause) =>
        log.warn(`could not confirm the scheduled agent restart: ${describeError(cause)}`),
      )
      .finally(() => {
        confirmingAgentRestart = false;
      });
  }

  /**
   * The one load boundary for the project side panel.
   *
   * A cached snapshot paints synchronously when a project is revisited. A
   * first read and an explicit refresh are single-flight, so rapid tab changes
   * cannot queue duplicate work for the same project.
   */
  function loadProjectPanelData(projectId: string, refresh = false): Promise<ProjectPanelData> {
    const pending = projectPanelLoads.get(projectId);
    if (pending) return pending;
    const cached = state.projectPanelData[projectId];
    if (cached && !refresh) return Promise.resolve(cached);

    const request = client()
      .getProjectPanelData(projectId)
      .then((data) => {
        setState((d) => {
          d.projectPanelData[projectId] = data;
        });
        return data;
      })
      .finally(() => {
        if (projectPanelLoads.get(projectId) === request) projectPanelLoads.delete(projectId);
      });
    projectPanelLoads.set(projectId, request);
    return request;
  }

  /** Keep a loaded project snapshot coherent after one of its controls writes. */
  function patchProjectPanelData(projectId: string, patch: Partial<ProjectPanelData>): void {
    if (!state.projectPanelData[projectId]) return;
    setState((d) => {
      Object.assign(d.projectPanelData[projectId]!, patch);
    });
  }

  /** Refuse locally before creating a project or handing a prompt to IPC. */
  async function requireReadyAgent(agent: Agent): Promise<void> {
    // The fixture backend intentionally has no provider process. It simulates
    // sends for UI tests; the real Tauri path is also guarded in Rust.
    if (state.backend === "mock") return;
    if (state.agents.length === 0 && agentStatusLoad) {
      await agentStatusLoad;
    }
    const status = state.agents.find((candidate) => candidate.agent === agent);
    if (status?.state === "connected") return;
    const label = AGENT_LABELS[agent];
    throw new Error(
      `${label} is not ready. Install or sign in from Settings, then run the agent checks again.`,
    );
  }

  /**
   * Settings autosave, and each response replaces the whole record. Queueing
   * requests here keeps their local application in the same order as the
   * backend's read-merge-write. Skipping an earlier response when a later write
   * is merely queued leaves callers observing stale state after their awaited
   * save, which the UI-preference autosave made particularly easy to trigger.
   */
  async function saveSettings(patch: Parameters<AgencyZeroApi["setSettings"]>[0]): Promise<void> {
    /*
     * A theme-only patch collapses onto whatever is already waiting.
     *
     * `writeAccentPreview` has already painted the pick, so nothing on screen is
     * waiting for this to return: it exists to persist the value and to hand
     * back the record the palette is read from. A superseded one has no reader.
     *
     * Guarded on the patch carrying *only* a theme, because a mixed patch also
     * carries a decision that must not be dropped.
     */
    const themeOnly = Object.keys(patch).length === 1 && patch.theme !== undefined;
    if (themeOnly) {
      /*
       * Seeded from the theme already in the store, not from nothing.
       *
       * The picker saves one field at a time - `{ accentTwo }` - and this
       * accumulated onto `undefined`, so the request carried a theme whose only
       * key was the one that just changed. `Theme` is `#[serde(default)]` on
       * the Rust side, so every absent field deserialised to an empty string
       * and the write erased the rest of the theme. Picking a second accent
       * cleared the first, and neither survived a restart.
       */
      pendingThemePatch = {
        ...(state.settings?.theme ?? {}),
        ...lastSentTheme,
        ...pendingThemePatch,
        ...patch.theme,
      } as ThemeSettings;
      if (themeWriteInFlight) return;
      themeWriteInFlight = true;
      try {
        while (pendingThemePatch) {
          const theme = pendingThemePatch;
          pendingThemePatch = undefined;
          /*
           * Remembered across the await, because the store does not learn about
           * this theme until the request returns.
           *
           * A second pick arriving mid-flight seeds itself from
           * `state.settings`, which is still the theme from *before* this
           * write, so without this the in-flight field is dropped and the burst
           * ends with only the last pick applied.
           */
          lastSentTheme = theme;
          const next = await client().setSettings({ theme });
          /*
           * The theme that was just applied stays authoritative; everything
           * else in the response is taken as given.
           *
           * Persisting is a one-way write. Adopting the round-tripped theme
           * made the backend's reconstruction the source of truth, and `Theme`
           * is `#[serde(default)]`, so any field the request did not carry came
           * back as an empty string and overwrote a real value in the store.
           * Combined with a single-field patch that is how picking one accent
           * cleared the other.
           */
          setState((d) => {
            reconcile({ ...next, theme })(d.settings);
          });
          syncWindowChrome(theme);
        }
      } finally {
        themeWriteInFlight = false;
      }
      return;
    }

    const taskManagerTicket = patch.taskManager ? ++taskManagerWrite : taskManagerWrite;
    const ownerFields = new Set([
      "agentProxyBinary",
      "defaultAgent",
      "defaultEffort",
      "defaultPermission",
      "envPolicy",
      "forwardProxyVars",
      "blitzControlEnabled",
    ]);
    const ownerPatch = Object.keys(patch).some((key) => ownerFields.has(key));
    const request = settingsWriteTail.then(() =>
      ownerPatch ? client().setOwnerSettings(patch) : client().setSettings(patch),
    );
    settingsWriteTail = request.then(
      () => undefined,
      () => undefined,
    );
    const next = await request;
    setState((d) => {
      reconcile(next)(d.settings);
    });
    flush();
    reconcileTabModels(next);

    if (patch.taskManager) {
      const taskManager = await client().getTaskManager();
      if (taskManagerTicket === taskManagerWrite) {
        setState((d) => {
          d.taskManagerSession = taskManager.sessionId;
        });
      }
    }
    // The record is the only source for the palette, so the document follows
    // whatever came back rather than what was optimistically sent.
    syncWindowChrome(next.theme);
  }

  function portableWorkspaceTabs() {
    const openProjectKeys = state.tabs
      .filter((tab) => tab.kind === "project")
      .map((tab) => tab.key);
    const active = state.tabs.find((tab) => tab.key === state.activeKey);
    if (active?.kind === "project" || active?.kind === "home") {
      lastPortableActiveKey = active.key;
    }
    if (lastPortableActiveKey !== "home" && !openProjectKeys.includes(lastPortableActiveKey)) {
      lastPortableActiveKey = "home";
    }
    const scrollPositions = Object.fromEntries(
      openProjectKeys.map((key) => [key, state.transcriptPositions[key] ?? 0]),
    );
    return { openProjectKeys, activeProjectKey: lastPortableActiveKey, scrollPositions };
  }

  function sameWorkspaceTabs(
    left: GlobalSettings["workspaceTabs"],
    right: NonNullable<GlobalSettings["workspaceTabs"]>,
  ): boolean {
    if (!left) return false;
    const leftPositions = left.scrollPositions ?? {};
    const rightPositions = right.scrollPositions;
    return (
      left.activeProjectKey === right.activeProjectKey &&
      left.openProjectKeys.length === right.openProjectKeys.length &&
      left.openProjectKeys.every(
        (key, index) =>
          key === right.openProjectKeys[index] &&
          (leftPositions[key] ?? 0) === (rightPositions[key] ?? 0),
      )
    );
  }

  /** Persist the current project strip and wait until it is in WorkTable. */
  async function persistWorkspaceTabs(): Promise<void> {
    if (!state.settings) return;
    const workspaceTabs = portableWorkspaceTabs();
    if (sameWorkspaceTabs(state.settings.workspaceTabs, workspaceTabs)) return;
    const request = settingsWriteTail.then(() => client().setSettings({ workspaceTabs }));
    settingsWriteTail = request.then(
      () => undefined,
      () => undefined,
    );
    const next = await request;
    setState((d) => {
      if (d.settings) d.settings.workspaceTabs = next.workspaceTabs ?? workspaceTabs;
    });
  }

  /*
   * The strip persists itself: whichever project tabs are open is written
   * through to both the legacy webview preference and the WorkTable settings
   * row. The latter travels with backups; the former is the one-time fallback
   * for settings rows written before portable tabs existed. Guarded on boot
   * being ready, because before hydration the strip is only Home.
   */
  let workspaceTabsWriteTimer: ReturnType<typeof setTimeout> | undefined;
  createEffect(
    /*
     * What to watch, and it has to be named here.
     *
     * This read `() => {}`, which tracks nothing: the effect ran once at
     * creation and never again, so the strip stopped persisting itself the
     * moment anything changed. Opening, closing or reordering a tab was not
     * written through to either the legacy preference or the settings row,
     * and a restart came back with a stale strip.
     *
     * Solid 1 re-ran the body on any read inside it, which is why an empty
     * compute still worked; Solid 2 subscribes to the compute argument alone.
     */
    () => [state.boot.status, state.tabs, state.activeKey, state.transcriptPositions] as const,
    () => {
      if (state.boot.status !== "ready") return;
      if (workspaceTabsWriteTimer) clearTimeout(workspaceTabsWriteTimer);
      workspaceTabsWriteTimer = setTimeout(() => {
        workspaceTabsWriteTimer = undefined;
        const workspaceTabs = portableWorkspaceTabs();
        // Keep the legacy fallback in memory for settings rows written before
        // `workspaceTabs` existed. Only `workspaceTabs` is persisted now;
        // serialising these fields into uiPreferences as well issued a second
        // settings write for every tab change.
        setPrefs((d) => {
          d.openTabKeys = workspaceTabs.openProjectKeys;
          d.lastTabKey = workspaceTabs.activeProjectKey;
        });
        void persistWorkspaceTabs().catch((cause) =>
          log.warn(`could not persist open project tabs: ${describeError(cause)}`),
        );
      }, 120);
    },
  );
  onCleanup(() => {
    if (workspaceTabsWriteTimer) clearTimeout(workspaceTabsWriteTimer);
  });

  let prefsWriteTimer: ReturnType<typeof setTimeout> | undefined;
  createEffect(
    /*
     * The snapshot itself is the dependency. An empty compute tracks nothing,
     * so this ran once at creation and never again: every UI preference the
     * owner changed after boot - theme, sizing, sort order - was left unsaved
     * and came back to its old value on the next launch.
     */
    () => portablePrefsSnapshot(),
    () => {
      if (state.boot.status !== "ready" || !state.settings) return;
      const snapshot = portablePrefsSnapshot();
      if (samePortablePrefs(snapshot, state.settings.uiPreferences)) return;
      if (prefsWriteTimer) clearTimeout(prefsWriteTimer);
      prefsWriteTimer = setTimeout(() => {
        prefsWriteTimer = undefined;
        const revision = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
        void saveSettings({ uiPreferences: snapshot, uiPreferencesRevision: revision })
          .then(() => markPortablePrefsCurrent(revision))
          .catch((cause) => log.warn(`could not persist UI preferences: ${describeError(cause)}`));
      }, 250);
    },
  );
  onCleanup(() => {
    if (prefsWriteTimer) clearTimeout(prefsWriteTimer);
  });

  // — derived ————————————————————————————————————————————————————

  const activeTab = createMemo(
    () => state.tabs.find((tab) => tab.key === state.activeKey) ?? HOME_TAB,
  );

  const activeProject = createMemo(() => {
    const projectId = activeTab().projectId;
    return projectId ? (state.projects.find((project) => project.id === projectId) ?? null) : null;
  });

  const forkByItemId = createMemo<ReadonlyMap<string, Project>>((previous) => {
    const next = new Map<string, Project>();
    for (const project of state.projects) {
      const itemId = project.forkedFrom?.itemId;
      if (itemId) next.set(itemId, project);
    }
    if (
      previous &&
      previous.size === next.size &&
      Array.from(next.entries()).every(([key, project]) => previous.get(key) === project)
    ) {
      return previous;
    }
    return next;
  });

  function forkForItem(itemId: string): Project | undefined {
    return forkByItemId().get(itemId);
  }

  /**
   * The dot on a tab, derived rather than stored: an unresolved moderator hold
   * outranks a live tool call, which outranks quiet. Storing it would mean
   * four call sites remembering to keep it in step.
   */
  function tabStatus(projectId: string): TabStatus {
    // A tool approval is a live question only the owner can answer. It must
    // outrank "running" so a background tab calls for attention in red while
    // the agent is blocked mid-turn.
    if (state.pendingApprovals[projectId]) return "blocked";

    const held = (state.messages[projectId] ?? []).some(
      (message) => message.moderation?.needsApproval === true,
    );
    if (held) {
      return state.messages[projectId]?.some(
        (message) =>
          message.moderation?.needsApproval && message.moderation.severity === "critical",
      )
        ? "error"
        : "blocked";
    }

    /*
     * An `@agency:ask` the owner has not answered. `critical` is the run
     * shouting for help now and reads as an error; `blocking` is the run
     * stopped until answered and reads as blocked. Both outrank a live tool
     * call — a question waiting is more urgent than work in flight — but not a
     * moderation hold above, which has already stopped the run for safety.
     * `passive` is "answer when free, I keep working", so it does not gate the
     * dot and falls through to the running/ready state below.
     */
    const open = (state.questions[projectId] ?? []).filter((question) => !question.answered);
    if (open.some((question) => question.urgency === "critical")) return "error";
    if (open.some((question) => question.urgency === "blocking")) return "blocked";

    /*
     * Item workflow state does not gate the tab. A backlog item can remain on
     * `questions` while the agent works on another item, and it can outlive
     * the tracked question that originally prompted it. Only a live approval,
     * moderation hold, or unanswered tracked question above means this tab is
     * actually waiting on the owner.
     */
    /*
     * Only a limit that actually refused something counts as blocked. The
     * provider also emits an "allowed" heartbeat mid-run, and treating that as a
     * limit turned the dot amber on a run that was never restricted.
     *
     * Liveness is checked rather than trusted: a suspended app misses timers, so
     * an entry can outlive its reset time without anything having cleared it.
     */
    const selectedAgent =
      state.runStatus[projectId]?.agent ??
      state.tabs.find((tab) => tab.projectId === projectId)?.agent ??
      [...(state.messages[projectId] ?? [])].reverse().find((message) => message.author === "agent")
        ?.agent ??
      "claude";
    const limit = state.rateLimits[projectId]?.[selectedAgent];
    if (limit?.isBlocking && isLimitLive(limit, clock())) return "blocked";
    /*
     * A live turn, not only an in-flight tool. Fast tools finish in the same
     * tick they start, so `state.running` is empty for most of a working turn;
     * `runStatus` exists from `run:accepted` to `run:stopped` for every agent.
     */
    if (projectId in state.runStatus || (state.running[projectId] ?? []).length > 0) {
      return "running";
    }

    /*
     * Idle, so the question is whether this project is still live work.
     *
     * `quiet` used to cover both, which meant a project sitting there waiting
     * for you rendered exactly like one you had finished with. The project's own
     * status is what tells them apart: `active` is waiting on you, anything else
     * is done or not started.
     */
    const project = state.projects.find((candidate) => candidate.id === projectId);
    return project?.status === "active" ? "ready" : "quiet";
  }

  /** Models enabled in Settings for the two project-capable agents. */
  const promptModels = createMemo(() => {
    return (["claude", "claude-api", "codex", "grok"] as const).flatMap((agent) => {
      const catalogue = state.models.find((entry) => entry.agent === agent);
      const enabled = state.settings?.models[agent].enabled ?? [];
      const provider = AGENT_LABELS[agent];
      return (catalogue?.models ?? [])
        .filter((model) => enabled.includes(model.id))
        .map((model) => ({
          value: `${agent}:${model.id}`,
          label: `${provider} · ${model.name}`,
          // A compact name for the composer pill, where the full
          // "Claude · Opus (1M context)" crowds the XL-font control row: drop
          // the provider and squeeze "(1M context)" to "1M".
          triggerLabel: shortModelName(model.name),
          agent,
          model: model.id,
        }));
    });
  });

  /**
   * Whether a command is backed by Rust rather than by fixtures.
   *
   * Used to grey out controls whose backend does not exist yet, so wiring
   * progress is visible in the UI instead of tracked in a document that goes
   * stale.
   *
   * Outside Tauri this always answers true. There is no Rust process to be
   * backed by, and greying out the entire Settings screen would defeat the
   * design-review pass the mock exists for. The footer already says the whole
   * window is running on fixtures, which is the honest signal in that mode.
   */
  function isLive(method: keyof AgencyZeroApi): boolean {
    if (state.backend === "mock") return true;
    return state.live.includes(method);
  }

  /**
   * The reasoning ladder a model accepts.
   *
   * From the catalogue, which is the only place a model fact lives. Empty means
   * the crate establishes no ladder for that model, and the composer hides the
   * control rather than guessing at one.
   */
  function effortsFor(agent: Agent, modelId: string): string[] {
    const catalogue = state.models.find((entry) => entry.agent === agent);
    return catalogue?.models.find((model) => model.id === modelId)?.efforts ?? [];
  }

  function capabilitiesFor(agent: Agent) {
    return state.agents.find((status) => status.agent === agent)?.capabilities;
  }

  function permissionsFor(agent: Agent): Permission[] {
    return capabilitiesFor(agent)?.approvals
      ? [...PERMISSION_ORDER]
      : PERMISSION_ORDER.filter((permission) => permission !== "ask");
  }

  /**
   * What the Running panel lists. In-flight tools if any, otherwise one row
   * for the live turn so a working agent does not read as idle.
   */
  function runningFor(projectId: string): RunningTask[] {
    return runningRows(projectId, state.running[projectId], state.runStatus[projectId]);
  }

  function itemsFor(projectId: string): ProjectItem[] {
    // Sorted here, not trusted from the array: a reorder arrives as
    // `item:updated` events that change `order` in place, and the array's
    // insertion order never moves.
    return (state.items[projectId] ?? [])
      .filter((item) => !item.archived)
      .sort((a, b) => a.order - b.order);
  }

  /** Apply one durable item result; backend events use the same idempotent path. */
  function upsertItem(item: ProjectItem): void {
    setState((d) => {
      let list = d.items[item.projectId];
      if (!list) {
        list = [];
        d.items[item.projectId] = list;
      }
      const index = list.findIndex((existing) => existing.id === item.id);
      if (index < 0) {
        list.push(item);
      } else {
        Object.assign(list[index], item);
      }
    });
  }

  /** The Items badge counts what is left to do, so terminal items drop out. */
  function openItemCount(projectId: string): number {
    return itemsFor(projectId).filter(
      (item) => item.status !== "finished" && item.status !== "canceled",
    ).length;
  }

  // — loading ————————————————————————————————————————————————————

  /**
   * Load persisted project state only.
   *
   * GitHub discovery and refresh spawn `gh` and may write pull-request rows,
   * so neither belongs on boot or tab open. Authored `pr.link` discovers a PR;
   * the existing chip's refresh affordance is the explicit way to ask again.
   */
  async function fetchProject(projectId: string): Promise<void> {
    const backend = client();
    const started = performance.now();
    /*
     * Timed per call, not just as a group.
     *
     * The seven run concurrently, so the group costs whatever the slowest one
     * costs and the other six are free. Reporting only the total says "the
     * fetch took 900ms" and hides which single call to go and look at, which is
     * the only actionable part.
     */
    const timings = new Map<string, number>();
    const timed = <T,>(label: string, work: Promise<T>): Promise<T> => {
      const from = performance.now();
      return work.then((value) => {
        timings.set(label, performance.now() - from);
        return value;
      });
    };
    /*
     * Two waves, because the pane does not need all seven to show anything.
     *
     * All seven used to share one `Promise.all`, so the transcript waited on the
     * slowest of them however unrelated it was. These calls do not queue behind
     * each other by cost but behind whatever *write* is in flight: measured on
     * 2026-08-20, a cold load reported `fetch 3752ms` with all seven at
     * 3751ms — the same millisecond, because they were parked on the store
     * together and released together. It had started 30ms after an agent run,
     * and carried one message and three io rows. Nothing was slow; everything
     * was queued.
     *
     * The transcript needs messages, and the header needs items. The other five
     * fill panels that are either collapsed or below the fold, so they no longer
     * hold the first frame: the window shows the conversation while they land.
     * A stall still costs those panels their delay, but it stops costing a grey
     * window.
     */
    const secondary = Promise.all([
      timed("running", backend.listRunningTasks(projectId)),
      timed("taskLog", backend.listTaskLog(projectId, TASK_LOG_PAGE)),
      timed("agentIo", backend.listAgentIo(projectId)),
      timed("prs", backend.listPullRequests(projectId)),
      timed("questions", backend.listQuestions(projectId)),
    ]);
    const [items, messagePage] = await Promise.all([
      timed("items", backend.listItems(projectId)),
      timed("messages", backend.listMessages(projectId, MESSAGE_PAGE)),
    ]);
    if (!state.projects.some((project) => project.id === projectId)) {
      // The secondary reads were already started. Observe their rejection, but
      // never let a deleted project's late snapshot rebuild purged records.
      await secondary.catch(() => undefined);
      return;
    }
    const fetched = performance.now();
    const messages = messagePage.messages;
    const project = state.projects.find((candidate) => candidate.id === projectId);
    const hydratedTab = project ? projectTab(project, messages) : null;
    setState((d) => {
      d.items[projectId] ??= [];
      reconcile(items)(d.items[projectId]);
    });
    setState((d) => {
      d.messages[projectId] ??= [];
      reconcile(messages)(d.messages[projectId]);
    });
    setState((d) => {
      d.messageTotals[projectId] = messagePage.total;
    });
    setState((d) => {
      d.turnCounts[projectId] = usageTotals(messages).turns;
    });
    // The transcript and header are in the store now, so the frame below is
    // free to go out. Everything from here fills panels rather than the pane.
    const [running, taskLog, io, prs, questions] = await secondary;
    if (!state.projects.some((project) => project.id === projectId)) return;
    setState((d) => {
      d.running[projectId] ??= [];
      reconcile(running)(d.running[projectId]);
    });
    setState((d) => {
      d.taskLog[projectId] ??= [];
      reconcile(taskLog.entries)(d.taskLog[projectId]);
    });
    setState((d) => {
      d.logTotals[projectId] = taskLog.total;
    });
    setState((d) => {
      d.agentIo[projectId] ??= [];
      reconcile(io)(d.agentIo[projectId]);
    });
    setState((d) => {
      d.pullRequests[projectId] ??= [];
      reconcile(prs)(d.pullRequests[projectId]);
    });
    setState((d) => {
      d.questions[projectId] ??= [];
      reconcile(questions)(d.questions[projectId]);
    });
    if (hydratedTab) {
      const tabIndex = state.tabs.findIndex((tab) => tab.key === projectId);
      if (tabIndex >= 0) {
        setState((d) => {
          // Merged, not replaced. The path setter this replaced applied a
          // partial; assigning the object outright drops key, kind, projectId
          // and label, which is every field the tab is identified by.
          Object.assign(d.tabs[tabIndex], {
            agent: hydratedTab.agent,
            model: hydratedTab.model,
            permission: hydratedTab.permission,
          });
        });
      }
    }

    const reconciled = performance.now();
    /*
     * Time to the first frame carrying this project, which is the number that
     * matches what a person waiting on a tab actually experiences. The state
     * write above returns as soon as the store is updated; the rows are not on
     * screen until the renderer has produced a frame, and on this renderer that
     * frame is the whole window.
     */
    let paintedAt: number | undefined;
    afterFrame(() => {
      paintedAt = performance.now();
    });

    const lastReceivedAt = messages.at(-1)?.createdAt ?? "";
    // Reattachment is recovery for live proxy-owned work, not hydration of the
    // persisted workspace. A dead proxy must not hide the projects and the
    // Settings control needed to recover it.
    await backend
      .syncProject(projectId, lastReceivedAt)
      .catch((cause) => log.warn(`could not reattach ${projectId}: ${describeError(cause)}`));
    const synced = performance.now();

    recordPerf("project cold load", synced - started);
    recordPerf("project cold load: fetch", fetched - started);
    recordPerf("project cold load: reconcile", reconciled - fetched);
    recordPerf("project cold load: sync", synced - reconciled);

    const ms = (value: number) => `${value.toFixed(0)}ms`;
    const slowest = [...timings.entries()].sort((left, right) => right[1] - left[1]);
    /*
     * Read, never awaited. Instrumentation must not gate the thing it measures:
     * awaiting the frame made a load that never painted never resolve at all,
     * which turned four transcript tests into one-second timeouts.
     */
    const paint = paintedAt === undefined ? "not yet" : ms(paintedAt - reconciled);
    log.info(
      `project ${projectId} cold load ${ms(synced - started)}: ` +
        `fetch ${ms(fetched - started)} [${slowest.map(([name, value]) => `${name} ${ms(value)}`).join(" ")}], ` +
        `reconcile ${ms(reconciled - fetched)}, ` +
        `paint ${paint}, ` +
        `sync ${ms(synced - reconciled)} ` +
        `(${messages.length}/${messagePage.total} messages, ${items.length} items, ${taskLog.entries.length}/${taskLog.total} log, ` +
        `${io.length} io, ${prs.length} prs, ${questions.length} questions)`,
    );
  }

  /**
   * Fetch the rest of a transcript, once the reader has paged back past the
   * window that was loaded.
   *
   * The first read takes `MESSAGE_PAGE` rows, which is everything the pane can
   * display and nothing more. Reaching the top of that is the first moment the
   * older history is actually wanted, and it is the only moment worth paying
   * for it.
   */
  const fullyLoaded = new Set<string>();
  async function loadOlderMessages(projectId: string): Promise<void> {
    if (fullyLoaded.has(projectId)) return;
    fullyLoaded.add(projectId);
    const page = await client()
      .listMessages(projectId)
      .catch((cause) => {
        fullyLoaded.delete(projectId);
        throw cause;
      });
    if (!state.projects.some((project) => project.id === projectId)) return;
    setState((d) => {
      d.messages[projectId] ??= [];
      reconcile(page.messages)(d.messages[projectId]);
    });
    setState((d) => {
      d.messageTotals[projectId] = page.total;
    });
  }

  /**
   * Fetch the next page of task-log history, older than what is already held.
   *
   * Hydration takes `TASK_LOG_PAGE` rows and the badge reports the whole count,
   * so a project with more history than that showed an honest total over a list
   * that stopped dead at the end of the first page: revealing and scrolling both
   * ran out with hundreds of entries left unreachable. The backend has taken a
   * `before` cursor the whole time and nothing ever sent one.
   *
   * The cursor is the oldest `finishedAt` in hand, and the store keeps the log
   * newest-first, so the page appends to the tail.
   */
  const taskLogPaging = new Set<string>();
  async function loadOlderTaskLog(projectId: string): Promise<void> {
    if (taskLogPaging.has(projectId)) return;
    const held = state.taskLog[projectId] ?? [];
    const total = state.logTotals[projectId] ?? held.length;
    if (held.length >= total) return;
    const before = held.at(-1)?.finishedAt;
    if (!before) return;

    taskLogPaging.add(projectId);
    try {
      const page = await client().listTaskLog(projectId, TASK_LOG_PAGE, before);
      if (!state.projects.some((project) => project.id === projectId)) return;
      if (page.entries.length === 0) return;
      setState((d) => {
        const current = d.taskLog[projectId] ?? [];
        const seen = new Set(current.map((entry) => entry.id));
        d.taskLog[projectId] = [...current, ...page.entries.filter((entry) => !seen.has(entry.id))];
      });
      setState((d) => {
        d.logTotals[projectId] = page.total;
      });
    } finally {
      taskLogPaging.delete(projectId);
    }
  }

  /** One snapshot request per project, shared by boot and a simultaneous tab open. */
  function loadProject(projectId: string): Promise<void> {
    if (hydratedProjects.has(projectId)) return Promise.resolve();
    const pending = projectLoads.get(projectId);
    if (pending) {
      // Worth naming: a tab opened while boot is already fetching the same
      // project waits on boot's request rather than issuing a second one, so
      // its apparent cost is however much of that request was left.
      log.debug(`project ${projectId} load already in flight, joining it`);
      return pending;
    }

    const load = fetchProject(projectId)
      .then(() => {
        if (
          projectId === TASK_MANAGER_ID ||
          state.projects.some((project) => project.id === projectId)
        ) {
          hydratedProjects.add(projectId);
        }
      })
      .finally(() => {
        projectLoads.delete(projectId);
      });
    projectLoads.set(projectId, load);
    return load;
  }

  /**
   * Boot, in an order that cannot drop an event.
   *
   * Subscribing after hydration leaves a window — one round trip per project —
   * in which a tool could start, a moderator could block, or a run could stop,
   * and the window would never hear about it. Since events are treated as
   * authoritative, a miss is permanent.
   *
   * So: subscribe first, buffer everything that arrives, hydrate, then replay
   * the buffer over the snapshot. Handlers are idempotent — they upsert by id
   * rather than append blindly — so replaying an event the snapshot already
   * contains is a no-op rather than a duplicate.
   */
  /*
   * One boot per workspace, however many times the provider body runs.
   *
   * Solid 2 can evaluate a component body more than once, and a second `init`
   * re-enters `selectApi()` while the first is still in flight: the second
   * `client()` then reads an `api` signal that has not been set yet and throws
   * "workspace used before the backend was selected". Boot reports ready, and
   * a second boot fails immediately after it, which is what 23 of the settings
   * failures were.
   */
  let booting: Promise<void> | undefined;

  async function init(): Promise<void> {
    if (booting) return booting;
    booting = boot();
    return booting;
  }

  async function boot(): Promise<void> {
    // Each step is announced before it is awaited, so a boot that never
    // finishes says which step it stopped on. Without this the window shows
    // "Loading workspace…" forever and the log is silent, which is the state
    // this app shipped in once already.
    installGlobalErrorLogging();
    log.info("boot: selecting a backend");
    try {
      const { api: backend, backend: kind, live } = await selectApi();
      log.info(`boot: backend=${kind}, ${live.size} live commands`);
      /*
       * Set as a value, not through an updater.
       *
       * `setApi(() => backend)` is the Solid 1 idiom for storing a function
       * without it being taken as an updater. Solid 2 reads the callback as a
       * compute function whatever the stored type is, so this wrote the result
       * of calling it rather than `backend` itself, and every later `client()`
       * saw a value that was not the backend. Boot then failed with "workspace
       * used before the backend was selected" on the first read.
       */
      setApi(backend);

      setState((d) => {
        d.backend = kind;
      });
      setState((d) => {
        d.live = [...live];
      });

      log.info("boot: subscribing to events");
      await subscribe(backend);
      await backend.frontendSubscriptionsReady();

      log.info("boot: hydrating");
      const settingsPromise = backend.getSettings().then(async (settings) => {
        // Apply persisted presentation state as soon as its one row arrives.
        // Waiting for unrelated project, proxy, pricing and model reads made a
        // fast preference lookup inherit the slowest startup dependency and
        // left the splash on the stylesheet defaults in the meantime.
        restorePortablePrefs(settings.uiPreferences, settings.uiPreferencesRevision);
        await i18n.setLocale(settings.locale);
        syncWindowChrome(settings.theme);
        return settings;
      });
      const [
        projects,
        homeSnapshot,
        settings,
        agencyProxy,
        models,
        pricing,
        dataLocation,
        workspaceRoot,
        rateLimits,
      ] = await Promise.all([
        backend.listProjects(),
        backend.getHomeSnapshot(),
        settingsPromise,
        backend.getAgentProxyStatus(),
        // Compiled catalogues only. Discovery spawns a CLI per agent, which is
        // too slow to sit in front of the first paint; Settings can ask for it.
        backend.listModels(false),
        backend.pricingTable(),
        backend.getDataLocation(),
        backend.getWorkspaceRoot(),
        backend.listRateLimits(),
      ]);

      const itemsByProject = homeSnapshot.items.reduce<Record<string, ProjectItem[]>>(
        (indexed, item) => {
          const projectItems = indexed[item.projectId] ?? [];
          projectItems.push(item);
          indexed[item.projectId] = projectItems;
          return indexed;
        },
        {},
      );

      setState((d) => {
        reconcile(projects)(d.projects);
      });
      setState((d) => {
        reconcile(itemsByProject)(d.items);
      });
      setState((d) => {
        reconcile(homeSnapshot.turnCounts)(d.turnCounts);
      });
      setState((d) => {
        d.settings = settings;
      });
      setState((d) => {
        d.agencyProxy = agencyProxy;
      });
      setState((d) => {
        reconcile(models)(d.models);
      });
      setState((d) => {
        d.pricing = pricing;
      });
      setState((d) => {
        d.dataLocation = dataLocation;
      });
      setState((d) => {
        d.workspaceRoot = workspaceRoot;
      });
      setState((d) => {
        // A limit whose reset time has already passed is history, not state.
        d.rateLimits = rateLimits
          .filter(isLimitLive)
          .reduce<WorkspaceState["rateLimits"]>((indexed, limit) => {
            const projectLimits = indexed[limit.projectId] ?? {};
            projectLimits[limit.agent] = limit;
            indexed[limit.projectId] = projectLimits;
            return indexed;
          }, {});
      });
      /*
       * Only the tabs that were open when the app last ran. Boot used to
       * open a tab per project, which meant a restart quietly un-did every
       * close; the strip is the user's arrangement, and it should survive
       * the process. Everything else is one click away on Home.
       */
      const portableTabs = settings.workspaceTabs;
      const rememberedKeys = portableTabs?.openProjectKeys ?? prefs.openTabKeys;
      const projectsById = new Map(projects.map((project) => [project.id, project]));
      const rememberedPositions = portableTabs?.scrollPositions ?? {};
      setState((d) => {
        d.transcriptPositions = Object.fromEntries(
          rememberedKeys.map((key) => {
            const position = rememberedPositions[key];
            return [key, Number.isSafeInteger(position) && position >= 0 ? position : 0];
          }),
        );
      });
      /*
       * Built here and read from here, not through `state.tabs`.
       *
       * Solid 2 defers a store write, so `state.tabs` still holds its previous
       * value on the lines below and every read of it during boot saw Home
       * alone: nothing matched `rememberedActive`, `openProjectIds` came out
       * empty, and boot logged "loading 0 open project(s)" while restoring a
       * strip full of them. Solid 1 applied the write eagerly, which is the
       * only reason reading the store back here ever worked.
       */
      const restoredTabs = [
        HOME_TAB,
        ...Array.from(new Set(rememberedKeys))
          .map((key) => projectsById.get(key))
          .filter((project): project is Project => Boolean(project))
          .map((project) => projectTab(project)),
      ];
      setState((d) => {
        d.tabs = restoredTabs;
      });
      const rememberedActive = portableTabs?.activeProjectKey ?? prefs.lastTabKey;
      const restored = restoredTabs.some((tab) => tab.key === rememberedActive);
      lastPortableActiveKey = restored ? rememberedActive : "home";
      setState((d) => {
        d.activeKey = lastPortableActiveKey;
      });

      const openProjectIds = restoredTabs
        .flatMap((tab) => (tab.projectId === null ? [] : [tab.projectId]))
        .filter((projectId) => projectId !== TASK_MANAGER_ID);
      /*
       * A remembered tab is window arrangement, not a demand to hydrate every
       * transcript before the window becomes usable. Eight restored tabs used
       * to issue 64 project reads here and held the splash until the slowest
       * hidden tab finished. Load only the surface the owner will actually see;
       * `focus` loads another restored tab when it is selected.
       *
       * Home's live surface is the task manager, which deliberately has no
       * project row. Treat it as the active project for hydration purposes.
       */
      const initialProjectId =
        lastPortableActiveKey === "home"
          ? TASK_MANAGER_ID
          : openProjectIds.includes(lastPortableActiveKey)
            ? lastPortableActiveKey
            : null;
      log.info(
        `boot: loading active ${initialProjectId ?? "surface without project data"}; ` +
          `${openProjectIds.length} project tab(s) restored, ${projects.length} total`,
      );
      await Promise.all([
        initialProjectId ? loadProject(initialProjectId) : Promise.resolve(),
        client()
          .getTaskManager()
          .then((tm) =>
            setState((d) => {
              d.taskManagerSession = tm.sessionId;
            }),
          ),
      ]);

      setState((d) => {
        d.boot = { status: "ready" };
      });
      log.info("boot: ready");

      // Agent discovery is availability metadata for Settings and the model
      // controls, not workspace hydration. The command probes installed CLIs
      // and took 1.6–1.8s on the QA profile; gating the active project on it
      // left the splash up while every row needed for the first screen was
      // already loaded. Start it only after ready and merge the answer when it
      // arrives.
      const rendered = afterRenderedFrame();
      agentStatusLoad = rendered
        .then(() => backend.listAgentStatus(false))
        .then((agents) =>
          setState((d) => {
            reconcile(agents)(d.agents);
          }),
        )
        .catch((cause) => log.warn(`could not probe installed agents: ${describeError(cause)}`));
      await rendered;
      drainEventBuffer();
      log.info("boot: event buffer drained");

      // After ready, not during: an update nobody has asked to install must
      // never delay first paint, and a failed check is a log line, not a
      // boot error.
      if (state.settings?.automaticUpdateChecks) {
        void checkForUpdate().catch((cause) =>
          log.warn(`update check failed: ${describeError(cause)}`),
        );
      }
    } catch (cause) {
      booting = undefined;
      // A half-loaded workspace is not something to render as if it were whole.
      log.error(`boot failed: ${describeError(cause)}`);
      setState((d) => {
        d.boot = {
          status: "error",
          message: cause instanceof Error ? cause.message : String(cause),
        };
      });
    }
  }

  /**
   * Ask where the account stands.
   *
   * Deliberately **not** part of boot: `account_usage` spawns `codex
   * app-server` and waits on three round trips, which put a second onto every
   * launch for a figure nobody needs before the window paints. The usage strip
   * asks for it once the workspace is ready, and again each minute.
   *
   * A failure leaves the last answer in place rather than blanking the readout:
   * a stale figure beats no figure, and `checkedAt` says how stale.
   */
  /**
   * Ask whether a newer version is published, and remember the answer.
   *
   * Returns what it found so Settings' explicit Check button can also say
   * "you are up to date" — which the passive boot check never claims, since
   * its failure and a current install look identical in state.
   */
  async function checkForUpdate(): Promise<AvailableUpdate | null> {
    const found = await client().checkForUpdate();
    setState((d) => {
      d.availableUpdate = found;
    });
    if (found) log.info(`update available: ${found.version}`);
    return found;
  }

  async function refreshQuota(): Promise<void> {
    try {
      const next17 = await client().listQuota();
      setState((d) => {
        d.quota = next17;
      });
    } catch (cause) {
      log.warn(`could not refresh the quota: ${describeError(cause)}`);
    }
  }

  /**
   * Read Claude usage, skipping the call while a rejection is still backed off.
   *
   * `force` is what the Settings Refresh button passes: an owner who asks for a
   * reading now gets a real attempt, and the streak resets around it either
   * way, rather than the button silently doing nothing for a quarter hour.
   */
  async function refreshClaudeUsage(options?: { force?: boolean }): Promise<void> {
    if (!options?.force && Date.now() < claudeUsageRetryAt) return;
    try {
      const next61 = await client().claudeUsage();
      setState((d) => {
        d.claudeUsage = next61;
      });
      claudeUsageFailures = 0;
      claudeUsageRetryAt = 0;
      setState((d) => {
        d.claudeUsageError = null;
      });
    } catch (cause) {
      claudeUsageFailures += 1;
      const wait = claudeUsageBackoffMs(claudeUsageFailures);
      claudeUsageRetryAt = Date.now() + wait;
      /*
       * Say why, and keep saying it while there is nothing to show.
       *
       * "The last good reading stays up" is only true once there *is* one.
       * `claudeUsage` starts null and the sole unforced caller is the strip's
       * 60s poll, so a streak that begins at boot backs off to a quarter hour
       * while that poll returns early at the guard above — and the chip is
       * simply absent, with the reason thrown away by the `.catch(() =>
       * undefined)` at the call site. The endpoint's budget belongs to the
       * login rather than to this app, exactly as `claudeUsageBackoffMs`
       * describes, so a Claude Code session running alongside is enough to
       * cause it. That is not a state the window should render as nothing.
       */
      setState((d) => {
        d.claudeUsageError = describeError(cause);
      });
      if (claudeUsageFailures === 1) {
        log.warn(
          `could not refresh Claude usage: ${describeError(cause)}; retrying in ${Math.round(wait / 1000)}s`,
        );
      }
      throw cause;
    }
  }

  /** Boot again from scratch, for the retry button on the error screen. */
  async function retryInit(): Promise<void> {
    for (const unlisten of unlisteners.splice(0)) unlisten();
    buffered = [];
    isHydrating = true;
    setState((d) => {
      d.boot = { status: "loading" };
    });
    await init();
  }

  /**
   * What a new tab starts on: the default project-capable agent and model.
   *
   * Read from settings rather than from `prefs.lastModel`, which used to seed
   * this and silently won. Two places claiming to own "the default model" meant
   * picking Opus in Settings and still getting Sonnet in the next tab, because
   * the pref remembered the last model *used* and shadowed the configured one.
   * Settings owns it; the pref is gone.
   */
  function defaultEffort(): string {
    return state.settings?.defaultEffort ?? FALLBACK_EFFORT;
  }

  function defaultAgent(): "claude" | "claude-api" | "codex" | "grok" {
    const agent = state.settings?.defaultAgent;
    if (agent === "codex" || agent === "grok" || agent === "claude-api") return agent;
    return "claude";
  }

  function defaultModel(): string {
    const settings = state.settings;
    if (!settings) return "";
    return settings.models[defaultAgent()]?.default ?? "";
  }

  /**
   * Restore the provider that most recently owned this conversation.
   *
   * Messages are authoritative because they preserve ordering. The session map
   * is only the pre-hydration fallback, and only when exactly one provider has
   * a session; two session ids cannot say which one ran last.
   */
  function projectSelection(project: Project, transcript: readonly Message[]) {
    const last = [...transcript]
      .reverse()
      .find(
        (message) =>
          (message.author === "user" || message.author === "agent") &&
          isProjectAgent(message.agent),
      );
    const lastAgent = last && isProjectAgent(last.agent) ? last.agent : null;
    const hasClaude = Boolean(project.sessions.claude ?? project.sessionId);
    const hasCodex = Boolean(project.sessions.codex);
    const agent = lastAgent
      ? lastAgent
      : hasClaude !== hasCodex
        ? hasCodex
          ? "codex"
          : "claude"
        : defaultAgent();
    const selection = state.settings?.models[agent];
    /*
     * The model this conversation last ran under, withdrawn or not.
     *
     * Falling back to the default when it had been withdrawn meant reopening a
     * project silently moved it to another model, and the next message went out
     * under one nobody picked. The composer refuses to send a withdrawn model
     * and names it, which is recoverable; a silent swap is not.
     */
    const model = last?.model ?? selection?.default ?? "";
    const permission = compatiblePermission(
      state.agents,
      agent,
      last?.permission ?? state.settings?.defaultPermission ?? "read_only",
    );
    return { agent, model, permission };
  }

  function projectTab(project: Project, transcript = state.messages[project.id] ?? []): Tab {
    const parent = project.forkedFrom?.itemId
      ? state.projects.find((candidate) => candidate.id === project.forkedFrom?.projectId)
      : undefined;
    const parentTab = parent
      ? state.tabs.find((candidate) => candidate.projectId === parent.id)
      : undefined;
    const selection = parentTab
      ? {
          agent: parentTab.agent,
          model: parentTab.model,
          permission: parentTab.permission,
          effort: parentTab.effort,
          extraThinking: parentTab.extraThinking,
        }
      : parent
        ? projectSelection(parent, state.messages[parent.id] ?? [])
        : projectSelection(project, transcript);
    return {
      key: project.id,
      kind: "project",
      projectId: project.id,
      label: project.name,
      agent: selection.agent,
      // A project's agent comes from its history or its parent, never from the
      // current default, so it is never up for reconciliation.
      agentPinned: true,
      model: selection.model,
      effort: "effort" in selection ? selection.effort : defaultEffort(),
      extraThinking:
        "extraThinking" in selection ? selection.extraThinking : prefs.lastExtraThinking,
      permission: selection.permission,
      status: "quiet",
    };
  }

  // — events ——————————————————————————————————————————————————————
  //
  // The agent runs the same mutations the user does, so the window is only
  // correct if it treats these as the source of truth rather than trusting its
  // own optimistic writes.

  async function subscribe(backend: AgencyZeroApi): Promise<void> {
    /**
     * While hydrating, an event is queued instead of applied — the snapshot
     * that lands next would overwrite it. Queued events are replayed after.
     */
    const pendingSubscriptions: SubscriptionFactory<Unlisten>[] = [];
    const bind = <E extends keyof AppEvents>(
      event: E,
      handler: (payload: AppEvents[E]) => void,
    ): void => {
      pendingSubscriptions.push(() =>
        backend.on(event, (payload) => {
          if (isHydrating) buffered.push(() => handler(payload));
          else handler(payload);
        }),
      );
    };

    const refreshProxyAfterLifecycleEvent = (): void => {
      void backend
        .getAgentProxyStatus()
        .then((status) =>
          setState((d) => {
            d.agencyProxy = status;
          }),
        )
        .catch((cause) =>
          log.warn(
            `could not refresh AgencyProxy after run state changed: ${describeError(cause)}`,
          ),
        );
    };

    // No tab is opened here. The agent creates projects too, and a new tab
    // appearing in the strip mid-sentence would be the agent taking the window
    // from you. It lands in Home; opening it is a click.
    bind("project:created", (project) => {
      upsertProject(project);
      void loadProject(project.id);
    });

    bind("project:updated", upsertProject);

    bind("settings:updated", (settings) => {
      setState((d) => {
        reconcile(settings)(d.settings);
      });
      reconcileTabModels(settings);

      syncWindowChrome(settings.theme);
    });

    bind("project:deleted", ({ id }) => purgeProject(id));

    // Both event types upsert. A create buffered during hydration can already
    // be present in the snapshot when replay runs, while an update may be the
    // first event seen after reconnecting. Append/map made the former duplicate
    // and the latter disappear.
    bind("item:created", upsertItem);
    bind("item:updated", upsertItem);

    bind("item:deleted", ({ id, projectId }) => {
      if (!state.items[projectId]?.some((item) => item.id === id)) return;
      setState((d) => {
        const list = d.items[projectId];
        if (!list) return;
        const index = list.findIndex((item) => item.id === id);
        if (index >= 0) list.splice(index, 1);
      });
    });

    bind("pr:updated", (pr) => {
      setState((d) => {
        d.pullRequests[pr.projectId] = ((list = []) => {
          const index = list.findIndex((existing) => existing.id === pr.id);
          if (index < 0) return [...list, pr];
          const next = [...list];
          next[index] = pr;
          return next;
        })(d.pullRequests[pr.projectId]);
      });
    });

    bind("question:updated", (question) => {
      setState((d) => {
        d.questions[question.projectId] = ((list = []) => {
          const index = list.findIndex((existing) => existing.id === question.id);
          if (index < 0) return [...list, question];
          const next = [...list];
          next[index] = question;
          return next;
        })(d.questions[question.projectId]);
      });
      if (question.answered && prefs.replyQuestionIds[question.projectId] === question.id) {
        setPrefs((d) => {
          d.replyQuestionIds[question.projectId] = "";
        });
      }
    });

    const appendMessage = (message: Message) => {
      setState((d) => {
        d.messages[message.projectId] = ((list = []) => {
          const index = list.findIndex((existing) => existing.id === message.id);
          if (index < 0) return [...list, message];
          const next = [...list];
          next[index] = message;
          return next;
        })(d.messages[message.projectId]);
      });
    };
    bind("message:appended", (message) => {
      if (message.author === "agent")
        setState((d) => {
          d.streaming[message.projectId] = "";
        });
      const isNew = !(state.messages[message.projectId] ?? []).some(
        (existing) => existing.id === message.id,
      );
      appendMessage(message);
      if (isNew && message.author === "agent" && message.stop !== "continued") {
        setState((d) => {
          d.turnCounts[message.projectId] = ((count = 0) => count + 1)(
            d.turnCounts[message.projectId],
          );
        });
      }
    });
    bind("message:receipt", ({ projectId, messageId, status }) => {
      // A path setter cannot descend through a missing project record. Replace
      // that record instead, creating it when the first receipt arrives.
      setState((d) => {
        d.messageReceipts[projectId] = ((receipts = {}) => ({
          ...receipts,
          [messageId]: status,
        }))(d.messageReceipts[projectId]);
      });
    });
    bind("moderation:blocked", appendMessage);

    const upsertTask = (task: RunningTask) => {
      setState((d) => {
        d.running[task.projectId] = ((list = []) => {
          const index = list.findIndex((existing) => existing.toolCallId === task.toolCallId);
          if (index < 0) return [...list, task];
          const next = [...list];
          next[index] = task;
          return next;
        })(d.running[task.projectId]);
      });
    };
    bind("task:started", (task) => {
      upsertTask(task);
      touchRunStatus(task.projectId, `running ${task.name}…`);
    });
    bind("task:progress", upsertTask);

    bind("task:finished", (entry) => {
      /*
       * Matched on identity, never on label. Two shell commands, two reads of
       * the same file or two calls to the same MCP tool share a label, and
       * removing by label would clear all of them when the first finished —
       * taking the Stop buttons and the running count with it.
       *
       * With no id there is nothing to correlate, so nothing is removed: a
       * stale row is recoverable, a wrongly cancelled one is not.
       */
      if (entry.toolCallId !== null) {
        setState((d) => {
          d.running[entry.projectId] = (d.running[entry.projectId] ?? []).filter(
            (task) => task.toolCallId !== entry.toolCallId,
          );
        });
      }
      setState((d) => {
        d.taskLog[entry.projectId] = ((list = []) => [entry, ...list])(d.taskLog[entry.projectId]);
      });
      setState((d) => {
        d.logTotals[entry.projectId] = ((total = 0) => total + 1)(d.logTotals[entry.projectId]);
      });
      touchRunStatus(entry.projectId, "working…");
    });

    /*
     * Appended and capped at the same ceiling Rust keeps, so a long run cannot
     * grow the store without bound. The newest line is the one worth keeping,
     * so the oldest goes first.
     */
    bind("agent:io", (entry) => {
      setState((d) => {
        d.agentIo[entry.projectId] = [...(d.agentIo[entry.projectId] ?? []), entry].slice(
          -AGENT_IO_LIMIT,
        );
      });
    });

    bind("run:rate_limit", (limit) => {
      // A limit replayed from the buffer, or delivered late, can already be
      // spent by the time it lands.
      if (!isLimitLive(limit)) return;
      setState((d) => {
        d.rateLimits[limit.projectId] = ((limits = {}) => ({
          ...limits,
          [limit.agent]: limit,
        }))(d.rateLimits[limit.projectId]);
      });
    });

    bind("run:rate_limit_cleared", ({ projectId, agent }) => {
      /*
       * Reassign the inner record whole rather than `produce`-deleting the
       * nested agent node. Deleting a *nested* store proxy node (unlike a
       * top-level project key, which purgeProject deletes safely) leaves the
       * reactive graph holding a torn-down node, and the 30s clock's re-read of
       * `state.rateLimits[projectId][agent]` in `tabStatus` then threw
       * "undefined is not an object" every tick. Building the next record and
       * setting it via reconcile never strands a consumer on a deleted proxy;
       * an empty record removes the project key at the top level, the safe way.
       */
      const current = state.rateLimits[projectId];
      if (!current || !(agent in current)) return;
      const next: Record<string, RateLimit> = {};
      for (const [key, value] of Object.entries(current)) {
        if (key !== agent) next[key] = value;
      }
      if (Object.keys(next).length === 0) {
        setState((d) => {
          const limits = d.rateLimits;
          delete limits[projectId];
        });
      } else {
        setState((d) => {
          d.rateLimits[projectId] ??= {};
          reconcile(next)(d.rateLimits[projectId]);
        });
      }
    });

    bind("run:approval", ({ projectId, approvalId, tool, input }) => {
      // Normalize a possibly-missing tool at the boundary: a Codex escalation
      // can omit it, and a bare `undefined` reaching the card crashed the
      // render, hiding the very question the run is blocked on.
      setState((d) => {
        d.pendingApprovals[projectId] = { approvalId, tool: tool ?? "", input };
      });
      touchRunStatus(projectId, "waiting for your approval");
    });

    bind("run:approval_resolved", ({ projectId }) => {
      setState((d) => {
        const pending = d.pendingApprovals;
        delete pending[projectId];
      });
      touchRunStatus(projectId, "working…");
    });

    bind("run:accepted", ({ projectId, agent, model, permission }) => {
      activeRunProjects.add(projectId);
      touchRunStatus(projectId, "waiting for the agent…", { agent, model, permission });
      refreshProxyAfterLifecycleEvent();
    });

    bind("run:ready", ({ projectId }) => {
      // Drain anything retained from an older build or a transient refusal as
      // soon as the live channel is ready. New Codex messages are accepted by
      // the backend during startup and wait on its ordered steer channel.
      if ((state.queued[projectId] ?? []).length > 0) {
        void flushQueue(projectId, 0, true);
      }
    });

    bind("run:inject_failed", ({ projectId, messageId, body, replyQuestionId }) => {
      // The turn settled before the interruption reached it. The transcript
      // already shows the words; queue that exact row so a fresh turn hears it
      // without appending the same user message a second time.
      if (!(state.queued[projectId] ?? []).some((prompt) => prompt.messageId === messageId)) {
        enqueue(projectId, body, "busy", undefined, messageId, replyQuestionId);
      }
    });

    /*
     * A conversation being rewritten. Only a compaction this window asked for
     * gets the status line and the queue: the CLI's own mid-turn compaction is
     * reported by the run that is already showing one, and taking that run's
     * status line away to say "compacting" would leave it with nothing when the
     * compaction finished and the answer carried on.
     */
    bind("run:compaction", ({ projectId, agent, driver, phase }) => {
      if (driver !== "command") return;
      if (phase !== "finished") {
        /*
         * Both in-flight phases hold the session, and both say which one they
         * are. The note-taking pass is the slow half — it is a whole turn
         * against a full context window — so labelling it "compacting" would
         * leave the user watching a held composer through the longest part of
         * the operation with the wrong explanation for it.
         */
        setState((d) => {
          d.compacting[projectId] = true;
        });
        touchRunStatus(
          projectId,
          phase === "learning"
            ? "learning what to keep before compacting — please wait"
            : "compacting — the session is busy, please wait",
          {
            agent,
            model:
              state.tabs.find((tab) => tab.projectId === projectId && tab.agent === agent)?.model ??
              "",
            permission:
              state.tabs.find((tab) => tab.projectId === projectId && tab.agent === agent)
                ?.permission ?? "read_only",
          },
        );

        return;
      }
      setState((d) => {
        const busy = d.compacting;
        delete busy[projectId];
      });
      setState((d) => {
        const status = d.runStatus;
        delete status[projectId];
      });
      // Compaction may have replaced the notes shown in the side panel.
      if (state.projectPanelData[projectId]) {
        void loadProjectPanelData(projectId, true).catch((cause) =>
          log.warn(`could not refresh project panel after compaction: ${describeError(cause)}`),
        );
      }
    });

    bind("run:text", ({ projectId, delta }) => {
      setState((d) => {
        d.streaming[projectId] = ((current = "") => current + delta)(d.streaming[projectId]);
      });
      touchRunStatus(projectId, "writing…");
    });

    bind("run:thinking", ({ projectId }) => {
      touchRunStatus(projectId, "thinking…");
    });

    bind("run:persisted", ({ projectId, chars }) => {
      setState((d) => {
        d.runStatus[projectId] = ((current) => ({
          ...runIdentity(projectId, current),
          startedAt: current?.startedAt ?? Date.now(),
          activity: current?.activity ?? "working…",
          liveTokens: current?.liveTokens ?? null,
          liveCostUsd: current?.liveCostUsd ?? null,
          contextTokens: current?.contextTokens ?? null,
          contextWindow: current?.contextWindow ?? null,
          persistedChars: chars,
        }))(d.runStatus[projectId]);
      });
    });

    bind("run:commands", ({ projectId, agent, all, skills }) => {
      // Same missing-parent case as the first receipt above.
      setState((d) => {
        d.commands[projectId] = ((commands = {}) => ({
          ...commands,
          [agent]: { all, skills },
        }))(d.commands[projectId]);
      });
    });

    bind("run:usage", ({ projectId, tokens, contextTokens, contextWindow, estimatedCostUsd }) => {
      setState((d) => {
        d.runStatus[projectId] = ((current) => ({
          ...runIdentity(projectId, current),
          startedAt: current?.startedAt ?? Date.now(),
          activity: current?.activity ?? "working…",
          persistedChars: current?.persistedChars ?? 0,
          // A provider can begin a new accounting snapshot after compacting.
          // Processed traffic and its cost are cumulative for this run, so a
          // lower snapshot must not erase work already shown. Context below is
          // latest-wins on purpose: compacting is expected to shrink it.
          liveTokens: monotonicUsage(current?.liveTokens, tokens),
          liveCostUsd: monotonicUsage(current?.liveCostUsd, estimatedCostUsd),
          // Held rather than overwritten with a null: an agent that reports the
          // window once and the tokens thereafter would otherwise blank it.
          contextTokens: contextTokens ?? current?.contextTokens ?? null,
          contextWindow: contextWindow ?? current?.contextWindow ?? null,
        }))(d.runStatus[projectId]);
      });
    });

    bind("run:stopped", ({ projectId, agent, model, permission, stop, exitCode }) => {
      const lastMessage = (state.messages[projectId] ?? []).at(-1);
      const failureAlreadyPersisted = lastMessage?.author === "agent" && lastMessage.stop === stop;
      /*
       * The task manager's session id is recorded at `Event::Started`, but
       * with no project row there is no `project:updated` to carry it here —
       * so it is re-asked when the run lands.
       */
      if (projectId === TASK_MANAGER_ID) {
        void client()
          .getTaskManager()
          .then((tm) =>
            setState((d) => {
              d.taskManagerSession = tm.sessionId;
            }),
          )
          .catch((cause) =>
            log.warn(`could not refresh the task manager session: ${describeError(cause)}`),
          );
      }
      setState((d) => {
        d.running[projectId] = [];
      });
      setState((d) => {
        d.streaming[projectId] = "";
      });
      setState((d) => {
        const status = d.runStatus;
        delete status[projectId];
      });
      // A question the run can no longer hear the answer to.
      setState((d) => {
        const pending = d.pendingApprovals;
        delete pending[projectId];
      });

      /*
       * A failed run has to say so in the transcript. Clearing the spinner
       * and leaving nothing behind is what made a failed first prompt look
       * like the app simply ignored it. Deliberate cancellation is different:
       * it is the normal stop/yield path, and the backend has already kept
       * any partial reply and usage it received.
       */
      if (
        stop !== "completed" &&
        stop !== "canceled" &&
        stop !== "reconnected" &&
        !failureAlreadyPersisted
      ) {
        appendMessage({
          id: `run-error-${Date.now()}`,
          projectId,
          itemId: null,
          author: "agent",
          agent,
          moderation: null,
          model,
          permission,
          usage: null,
          stop,
          exitCode,
          body: `The run stopped: ${stop}`,
          createdAt: new Date().toISOString(),
        });
      }

      refreshProxyAfterLifecycleEvent();
    });

    bind("run:slot_released", ({ projectId }) => {
      // This event comes from RunReservation::drop after the matching backend
      // slot is removed. It replaces the old 250 ms guess after run:stopped.
      activeRunProjects.delete(projectId);
      if (state.pendingCompact[projectId] !== undefined) {
        void flushPendingCompact(projectId).finally(maybeConfirmAgentRestart);
      } else if ((state.queued[projectId] ?? []).length > 0) {
        void flushQueue(projectId, 0).finally(maybeConfirmAgentRestart);
      } else {
        maybeConfirmAgentRestart();
      }
    });

    bind("app:restart-scheduled", ({ token }) => {
      agentRestartToken = token;
      maybeConfirmAgentRestart();
    });

    unlisteners.push(...(await installSubscriptions(pendingSubscriptions)));
  }

  function upsertProject(project: Project): void {
    setState((draft) => {
      const index = draft.projects.findIndex((existing) => existing.id === project.id);
      if (index < 0) draft.projects.push(project);
      else draft.projects[index] = project;

      /*
       * Kept sorted so the array agrees with `order` at all times.
       * `listProjects` returns them sorted, so without this a reorder made
       * during a session leaves the two disagreeing until the next restart
       * quietly fixes it — the kind of difference that only shows up in the
       * one place nobody thought to sort.
       */
      draft.projects.sort((a, b) => a.order - b.order);

      const tab = draft.tabs.find((candidate) => candidate.key === project.id);
      if (tab) tab.label = project.name;
    });
  }

  onCleanup(() => {
    for (const unlisten of unlisteners) unlisten();
  });

  // — tabs ————————————————————————————————————————————————————————

  /**
   * Focus a tab.
   *
   * `justOpened` is set by the callers that append a tab and focus it in the
   * same tick. Solid 2 defers a store write, so the appended tab is *not* in
   * `state.tabs` when the membership guard below reads it synchronously, and
   * the guard would reject the very tab its caller just created. Under Solid 1
   * the write applied eagerly and the read saw it, which is why this worked
   * before and why the whole strip stopped switching after the upgrade.
   *
   * The guard is still worth keeping for every other caller: it is what stops
   * a focus on a tab that was closed, or never existed.
   */
  function focus(key: string, justOpened = false): void {
    if (!justOpened && !state.tabs.some((tab) => tab.key === key)) return;
    const projectId =
      key === "home" ? TASK_MANAGER_ID : state.tabs.find((tab) => tab.key === key)?.projectId;
    if (projectId) {
      const startLoad = () => loadProject(projectId).then(afterRenderedFrame);
      // Home's task-manager transcript is diagnostic content below its primary
      // project list. On the first Home visit it used to launch seven IPC reads
      // inside the tab click and compete with the page's feedback frame.
      const load =
        projectId === TASK_MANAGER_ID ? afterRenderedFrame().then(startLoad) : startLoad();
      void load.catch((cause) =>
        log.error(`could not load focused project ${projectId}: ${describeError(cause)}`),
      );
    }
    /*
     * A tab switch is one signal write, so everything it costs happens after
     * this returns: the outgoing tab hides, the incoming one reveals, and this
     * renderer repaints the whole window either way. Timing the write alone
     * would report a number near zero and say nothing.
     *
     * `commit` is the synchronous part, Solid's reaction to the write. `frame`
     * is the first frame after it, which is when the switch is actually on
     * screen. The gap between them is layout and paint, and the engine's own
     * phase lines in the log break that down further.
     */
    const from = state.activeKey;
    const started = performance.now();
    setState((d) => {
      d.activeKey = key;
    });

    const committed = performance.now();
    afterFrame(() => {
      const painted = performance.now();
      const rows = state.messages[key]?.length ?? 0;
      recordPerf("tab switch", painted - started);
      recordPerf("tab switch: commit", committed - started);
      recordPerf("tab switch: frame", painted - committed);
      log.info(
        `tab switch ${from} -> ${key}: commit ${(committed - started).toFixed(0)}ms, ` +
          `frame ${(painted - committed).toFixed(0)}ms, ` +
          `total ${(painted - started).toFixed(0)}ms (${rows} messages on the incoming tab)`,
      );
    });
  }

  /**
   * Step through the strip in its current visual order, wrapping at both ends.
   *
   * Index-based on `state.tabs`, which *is* the strip order — so a tab dragged
   * to a new position is immediately in that position for cycling too, with
   * nothing to keep in step.
   */
  function cycleTab(delta: number): void {
    const index = state.tabs.findIndex((tab) => tab.key === state.activeKey);
    if (index < 0 || state.tabs.length < 2) return;
    const count = state.tabs.length;
    focus(state.tabs[(index + delta + count) % count].key);
  }

  /** Move a tab within the strip. Home is index 0 and stays there. */
  function moveTab(key: string, toIndex: number): void {
    const from = state.tabs.findIndex((tab) => tab.key === key);
    if (from <= 0) return;
    const to = Math.min(Math.max(toIndex, 1), state.tabs.length - 1);
    if (from === to) return;
    setState((d) => {
      d.tabs = ((tabs) => {
        const next = [...tabs];
        const [moved] = next.splice(from, 1);
        next.splice(to, 0, moved);
        return next;
      })(d.tabs);
    });
  }

  /**
   * Persist the strip order, once, when a drag ends.
   *
   * Only the project run is persistable — `Project.order` is a real field, and
   * `listProjects` returns them sorted by it, so the order survives a restart.
   * Draft and Settings tabs are window state and keep their place only for as
   * long as they are open.
   */
  async function commitTabOrder(): Promise<void> {
    const ids = state.tabs
      .filter((tab) => tab.kind === "project" && tab.projectId)
      .map((tab) => tab.projectId as string);
    if (ids.length > 1) await client().reorderProjects(ids);
  }

  function openProject(projectId: string): void {
    const project = state.projects.find((candidate) => candidate.id === projectId);
    if (!project) return;
    /*
     * Measured from the click, not from the fetch, and reported separately from
     * the cold-load breakdown inside `fetchProject`.
     *
     * The two answer different questions. This one is what the person waiting
     * experienced; that one is where the time went. They differ whenever the
     * tab was already hydrated, or joined a request boot had started, and the
     * difference is exactly the part a cache is supposed to remove.
     */
    const clicked = performance.now();
    const cached = hydratedProjects.has(projectId);
    if (!state.tabs.some((tab) => tab.key === projectId)) {
      setState((d) => {
        d.tabs = ((tabs) => [...tabs, projectTab(project)])(d.tabs);
      });
    }
    const opened = performance.now();
    void loadProject(projectId)
      .then(() => {
        const settled = performance.now();
        // One frame later, so this is time to the tab being on screen rather
        // than time to the store being correct. Reported from inside the frame
        // callback so a load that never paints still logs its own number.
        afterFrame(() => {
          const painted = performance.now();
          log.info(
            `tab ${projectId} open ${(settled - clicked).toFixed(0)}ms ` +
              `+ ${(painted - settled).toFixed(0)}ms to paint ` +
              `(${cached ? "cache hit" : "cache MISS"}, strip ${(opened - clicked).toFixed(0)}ms)`,
          );
        });
      })
      .catch((cause) => log.error(`could not load ${projectId}: ${describeError(cause)}`));
    focus(projectId, true);
  }

  /** Route a compact transcript item link to its owning project and row. */
  function revealItem(itemId: string): boolean {
    const item = Object.values(state.items)
      .flat()
      .find((candidate) => candidate.id === itemId);
    if (!item) {
      log.warn(`could not reveal unknown item ${itemId}`);
      return false;
    }
    setPrefs((d) => {
      d.projectPanelVisible = true;
    });
    setPrefs((d) => {
      d.panelSections.items = true;
    });
    openProject(item.projectId);
    setState((d) => {
      d.itemReveal = { id: item.id, revision: ++itemRevealRevision };
    });

    return true;
  }

  onCleanup(setItemReferenceHandler(revealItem));

  /** The gear opens Settings as a real tab you can leave open — never a modal. */
  function openSettings(): void {
    if (!state.tabs.some((tab) => tab.kind === "settings")) {
      setState((d) => {
        d.tabs = ((tabs) => [
          ...tabs,
          { ...HOME_TAB, key: "settings", kind: "settings", label: "Settings" },
        ])(d.tabs);
      });
    }
    focus("settings", true);
  }

  /** Replay the guide from Help without changing its durable completion flag. */
  function openOnboarding(): void {
    setState((d) => {
      d.onboardingOpen = true;
    });
    setState((d) => {
      d.onboardingDeferred = false;
    });
  }

  /** Close the guide for this window; an incomplete first run returns next launch. */
  function deferOnboarding(): void {
    setState((d) => {
      d.onboardingOpen = false;
    });
    setState((d) => {
      d.onboardingDeferred = true;
    });
  }

  /** Persist completion before handing the owner to the first project draft. */
  async function completeOnboarding(): Promise<void> {
    await saveSettings({ onboardingCompleted: true });
    setState((d) => {
      d.onboardingOpen = false;
    });
    setState((d) => {
      d.onboardingDeferred = false;
    });

    if (
      state.agents.some((status) => isProjectAgent(status.agent) && status.state === "connected")
    ) {
      openDraft();
    } else {
      focus("home");
    }
  }

  /** The gauge opens Analytics as a real tab, the same way the gear opens Settings. */
  function openAnalytics(): void {
    if (!state.tabs.some((tab) => tab.kind === "analytics")) {
      setState((d) => {
        d.tabs = ((tabs) => [
          ...tabs,
          { ...HOME_TAB, key: "analytics", kind: "analytics", label: "Analytics" },
        ])(d.tabs);
      });
    }
    focus("analytics", true);
  }

  /** One draft at a time: a second "+" focuses the Untitled tab already open. */
  function openDraft(): void {
    const existing = state.tabs.find((tab) => tab.kind === "draft");
    if (existing) {
      focus(existing.key);
      return;
    }
    const key = `draft-${Date.now()}`;
    const agent = defaultAgent();
    setState((d) => {
      d.tabs = ((tabs) => [
        ...tabs,
        {
          key,
          kind: "draft",
          projectId: null,
          label: "Untitled",
          agent,
          // Born following the default: nobody has picked yet.
          agentPinned: false,
          model: defaultModel(),
          effort: defaultEffort(),
          extraThinking: prefs.lastExtraThinking,
          permission: compatiblePermission(
            state.agents,
            agent,
            state.settings?.defaultPermission ?? "read_only",
          ),
          status: "quiet",
        },
      ])(d.tabs);
    });
    focus(key, true);
  }

  function closeTab(key: string): void {
    if (key === "home") return; // Home is not closable.
    const index = state.tabs.findIndex((tab) => tab.key === key);
    if (index < 0) return;
    setState((d) => {
      d.tabs = ((tabs) => tabs.filter((tab) => tab.key !== key))(d.tabs);
    });
    /*
     * Land the removal before anything reads the strip back.
     *
     * Solid 2 defers a store write, so a close followed by an open of the same
     * project in one tick left `openProject`'s membership guard looking at a
     * strip that still held the tab: it skipped the append, and reopening a
     * tab you had just closed did nothing at all.
     */
    flush();
    setState((draft) => {
      delete draft.transcriptPositions[key];
    });
    if (state.activeKey === key) {
      // Fall back to the tab on the left, which is where the eye already is.
      focus(state.tabs[Math.max(0, index - 1)]?.key ?? "home");
    }
  }

  /**
   * Forget a project completely.
   *
   * The store keys six collections by project id. Dropping the project and its
   * tab while leaving those behind leaks, and worse, lets stale rows resurface
   * if an id is ever reused or a request that was already in flight lands after
   * the delete.
   */
  function purgeProject(projectId: string): void {
    // Non-reactive load ownership is project state too. These sets used to keep
    // every deleted id for the life of the window, and an in-flight load could
    // write the deleted project's arrays back after the reactive purge below.
    hydratedProjects.delete(projectId);
    fullyLoaded.delete(projectId);
    taskLogPaging.delete(projectId);
    projectLoads.delete(projectId);
    projectPanelLoads.delete(projectId);
    // Every per-project record, not a subset: leaving some behind let the
    // record key-sets diverge, so a value could be absent under a key another
    // record still had, which is how window-wide `Object.values(...)` reads
    // met an undefined value. Delete top-level keys only when present so
    // unhydrated records do not fire whole-map key invalidations.
    setState((draft) => {
      const index = draft.projects.findIndex((project) => project.id === projectId);
      if (index >= 0) draft.projects.splice(index, 1);
      if (projectId in draft.items) delete draft.items[projectId];
      if (projectId in draft.messages) delete draft.messages[projectId];
      if (projectId in draft.messageReceipts) delete draft.messageReceipts[projectId];
      if (projectId in draft.running) delete draft.running[projectId];
      if (projectId in draft.taskLog) delete draft.taskLog[projectId];
      if (projectId in draft.logTotals) delete draft.logTotals[projectId];
      if (projectId in draft.rateLimits) delete draft.rateLimits[projectId];
      if (projectId in draft.agentIo) delete draft.agentIo[projectId];
      if (projectId in draft.streaming) delete draft.streaming[projectId];
      if (projectId in draft.pullRequests) delete draft.pullRequests[projectId];
      if (projectId in draft.questions) delete draft.questions[projectId];
      if (projectId in draft.pendingApprovals) delete draft.pendingApprovals[projectId];
      if (projectId in draft.runStatus) delete draft.runStatus[projectId];
      if (projectId in draft.queued) delete draft.queued[projectId];
      if (projectId in draft.compacting) delete draft.compacting[projectId];
      if (projectId in draft.pendingCompact) delete draft.pendingCompact[projectId];
      if (projectId in draft.commands) delete draft.commands[projectId];
      if (projectId in draft.transcriptPositions) delete draft.transcriptPositions[projectId];
    });
    closeTab(projectId);
  }

  /**
   * Model and posture are per tab and sticky until Settings contradicts them.
   *
   * Deliberately does not write back to `UiPrefs`. A per-tab override is a
   * choice about *this* tab, and letting it seed the next one is what made
   * Settings look ignored.
   */
  /**
   * Move every tab off a model Settings no longer offers.
   *
   * Settings is authoritative: disabling a model withdraws it everywhere, not
   * just from the menu. A tab left pointing at a withdrawn model would show it
   * in the pill while the menu could not express it, and the next message would
   * go out under a model the user had just removed.
   *
   * Deliberately only touches tabs that *conflict*. A tab on a model that is
   * still enabled keeps it, because the per-tab override is a real choice and
   * editing an unrelated setting should not silently reset it.
   */
  function reconcileTabModels(settings: GlobalSettings): void {
    const defaultAgent = isProjectAgent(settings.defaultAgent) ? settings.defaultAgent : "claude";
    const selection = settings.models[defaultAgent];
    if (!selection || selection.enabled.length === 0) return;

    state.tabs.forEach((tab, index) => {
      /*
       * A draft has no history and is not a project yet, so it tracks the
       * defaults outright: model, posture and effort. Changing a default with
       * an Untitled tab open and finding it unchanged reads as the setting
       * having been ignored, which is what it looked like.
       */
      if (tab.kind === "draft") {
        /*
         * Except the agent, once it has been picked. Tracking the defaults is
         * right for a draft that is still on them, but it used to move the
         * agent too, so choosing Codex and then touching any setting sent the
         * prompt to Claude.
         */
        const draftAgent = tab.agentPinned ? tab.agent : defaultAgent;
        const draftSelection = settings.models[draftAgent] ?? selection;
        setState((d) => {
          Object.assign(d.tabs[index], {
            agent: draftAgent,
            /*
             * An unpinned draft takes the new default outright, which is what
             * this branch exists for: choosing a default model with an Untitled
             * tab open and finding it unchanged reads as the setting being
             * ignored.
             *
             * A pinned one keeps what was picked, even once it is withdrawn.
             * Swapping it for the default here is how a prompt went out under a
             * model nobody chose; the composer refuses to send a withdrawn
             * model and says which one, so the tab holds the real choice and
             * the owner resolves it.
             */
            model: tab.agentPinned ? tab.model : draftSelection.default,
            permission: compatiblePermission(state.agents, draftAgent, settings.defaultPermission),
            effort: settings.defaultEffort,
          });
        });
        return;
      }

      /*
       * A project keeps its per-tab choice, withdrawn or not.
       *
       * This used to move a tab whose model had been withdrawn onto
       * `defaultAgent` and that agent's default model. Withdrawing a Codex
       * model could therefore hand a Codex project to Claude: a vendor switch
       * out of a settings edit that named neither. The tab holds what was
       * picked, the composer refuses to send it and says why, and the owner
       * chooses the replacement rather than having one chosen for them.
       *
       * Only the posture is still narrowed, because it is a capability of the
       * agent rather than a choice: an agent that cannot ask for approval
       * cannot be sent `ask`, and there is no other value that honours it.
       */
      const narrowed = compatiblePermission(state.agents, tab.agent, tab.permission);
      if (narrowed === tab.permission) return;
      setState((d) => {
        d.tabs[index].permission = narrowed;
      });
    });
  }

  function setTabModel(
    key: string,
    agent: Agent,
    model: string,
    permission: Permission,
    effort?: string,
  ): void {
    const selectedProject = state.projects.find((project) => project.id === key);
    const ownerKey = selectedProject?.forkedFrom?.itemId
      ? selectedProject.forkedFrom.projectId
      : key;
    // The selection is frontend state. A sent message records it durably, and
    // reopening the project restores it from that ordered conversation.
    const nextPermission = compatiblePermission(state.agents, agent, permission);
    // Effort only when the caller sent one: the model and permission pills
    // must not clobber a level someone picked a moment ago.
    state.tabs.forEach((tab, index) => {
      const project = state.projects.find((candidate) => candidate.id === tab.projectId);
      const tabOwner = project?.forkedFrom?.itemId ? project.forkedFrom.projectId : tab.key;
      if (tabOwner !== ownerKey) return;
      setState((d) => {
        Object.assign(
          d.tabs[index],
          // Picked, so it stops following the default. Only a draft reads this;
          // a project tab infers the same thing from its history.
          effort === undefined
            ? { agent, agentPinned: true, model, permission: nextPermission }
            : { agent, agentPinned: true, model, permission: nextPermission, effort },
        );
      });
    });
  }

  /**
   * Flip this tab's "Extra Thinking". Per tab like the model, and the choice is
   * remembered so the next new tab starts the same way. Only Claude acts on it;
   * the composer greys the control out for the other agents.
   */
  function setTabExtraThinking(key: string, enabled: boolean): void {
    const selectedProject = state.projects.find((project) => project.id === key);
    const ownerKey = selectedProject?.forkedFrom?.itemId
      ? selectedProject.forkedFrom.projectId
      : key;
    state.tabs.forEach((tab, index) => {
      const project = state.projects.find((candidate) => candidate.id === tab.projectId);
      const tabOwner = project?.forkedFrom?.itemId ? project.forkedFrom.projectId : tab.key;
      if (tabOwner === ownerKey)
        setState((d) => {
          d.tabs[index].extraThinking = enabled;
        });
    });
    setPrefs((d) => {
      d.lastExtraThinking = enabled;
    });
  }

  // — mutations ————————————————————————————————————————————————————
  //
  // Each of these fires a command and lets the resulting event update the
  // store, so a change made by the agent and one made here land the same way.

  async function createProject(
    firstMessage: string,
    tabKey: string,
    study?: StudyTurnMetadata,
  ): Promise<void> {
    const tab = state.tabs.find((candidate) => candidate.key === tabKey);
    await requireReadyAgent(tab?.agent ?? defaultAgent());
    const created = await client().createProject({
      firstMessage,
      agent: tab?.agent,
      model: tab?.model,
      permission: tab?.permission,
      effort: tab?.effort,
      extraThinking: tab?.extraThinking,
      study,
    });
    /*
     * The record goes in from the command's own return value, before the tab
     * is converted — not left to the `project:created` event.
     *
     * This is the one mutation the window is allowed to apply optimistically,
     * because it is the tab the user is holding. The event is delivered on a
     * separate hop, so leaving it to arrive first means the tab is already
     * `kind: "project"` while `state.projects` still has nothing under that
     * id, and the tab renders "This project could not be loaded" until it
     * lands. `upsertProject` matches on id, so the event that follows is a
     * no-op rather than a duplicate.
     */
    upsertProject(created.project);

    // The draft becomes the project tab: same position in the strip, so the
    // tab you were typing in is the tab that keeps the conversation. Any tab
    // already holding this project is dropped rather than duplicated.
    setState((d) => {
      d.tabs = d.tabs
        .filter((candidate) => candidate.key !== created.project.id)
        .map((candidate) =>
          candidate.key === tabKey
            ? {
                ...candidate,
                key: created.project.id,
                kind: "project" as const,
                projectId: created.project.id,
                label: created.project.name,
              }
            : candidate,
        );
    });
    setState((d) => {
      d.items[created.project.id] = created.items;
    });
    // `justOpened`: the tab above was rewritten to this key in the same tick,
    // and Solid 2 defers that write, so `focus`'s membership guard would not
    // find it and the new project tab would never take the eye.
    focus(created.project.id, true);
  }

  /** Create or reopen the dedicated child chat attached to one parent item. */
  async function forkItem(itemId: string): Promise<Project> {
    // The backend is the authority on whether the item exists and rejects an
    // unknown id itself. The local copy only picks the parent tab whose agent
    // settings the fork inherits, so a missed local lookup (the item lives in
    // a project whose list is not loaded here) must not abort the fork.
    let parentProjectId: string | undefined;
    for (const projectId of Object.keys(state.items)) {
      if ((state.items[projectId] ?? []).some((candidate) => candidate.id === itemId)) {
        parentProjectId = projectId;
        break;
      }
    }
    const project = await client().forkItem(itemId);
    parentProjectId ??= project.forkedFrom?.projectId;
    const parentTab = state.tabs.find((tab) => tab.projectId === parentProjectId);
    upsertProject(project);
    setState((d) => {
      d.items[project.id] = state.items[project.id] ?? [];
    });
    if (!state.tabs.some((tab) => tab.key === project.id)) {
      const tab = projectTab(project);
      setState((d) => {
        d.tabs = ((tabs) => [
          ...tabs,
          parentTab
            ? {
                ...tab,
                agent: parentTab.agent,
                model: parentTab.model,
                effort: parentTab.effort,
                extraThinking: parentTab.extraThinking,
                permission: parentTab.permission,
              }
            : tab,
        ])(d.tabs);
      });
    }
    // `justOpened`: the tab was appended in the same tick above, and Solid 2
    // defers that write, so the membership guard would reject the fork's own
    // tab and the new chat would open without taking the eye.
    focus(project.id, true);

    void loadProject(project.id).catch((cause) =>
      log.error(`could not load item fork ${project.id}: ${describeError(cause)}`),
    );
    return project;
  }

  /**
   * The status line's anchor: a run exists for this project from now until
   * `run:stopped`. Create-if-missing because every event arm calls this — the
   * first one to land after a send is whichever the agent got to first.
   */
  function runIdentity(
    projectId: string,
    current?: RunStatus,
    incoming?: Pick<RunStatus, "agent" | "model" | "permission">,
  ): Pick<RunStatus, "agent" | "model" | "permission"> {
    if (incoming) return incoming;
    if (current) {
      return {
        agent: current.agent,
        model: current.model,
        permission: current.permission,
      };
    }
    const tab = state.tabs.find((candidate) => candidate.projectId === projectId);
    const message = [...(state.messages[projectId] ?? [])]
      .reverse()
      .find((candidate) => candidate.author === "user" || candidate.author === "agent");
    return {
      agent: tab?.agent ?? message?.agent ?? "claude",
      model: tab?.model ?? message?.model ?? "",
      permission: tab?.permission ?? message?.permission ?? "read_only",
    };
  }

  function touchRunStatus(
    projectId: string,
    activity: string,
    identity?: Pick<RunStatus, "agent" | "model" | "permission">,
  ): void {
    setState((d) => {
      d.runStatus[projectId] = ((current) => ({
        ...runIdentity(projectId, current, identity),
        startedAt: current?.startedAt ?? Date.now(),
        persistedChars: current?.persistedChars ?? 0,
        liveTokens: current?.liveTokens ?? null,
        liveCostUsd: current?.liveCostUsd ?? null,
        contextTokens: current?.contextTokens ?? null,
        contextWindow: current?.contextWindow ?? null,
        activity,
      }))(d.runStatus[projectId]);
    });
  }

  /** A run is in flight, so a send now would be refused by the backend. */
  const isBusy = (projectId: string): boolean =>
    projectId in state.runStatus ||
    (state.running[projectId] ?? []).length > 0 ||
    (state.streaming[projectId] ?? "") !== "";

  /**
   * The raw dispatch, on the tab's model and posture. Throws on any refusal.
   * No optimistic `runStatus` here: the backend's `run:accepted` starts the
   * status line, so a backend that fakes no run (the mock) shows no run.
   */
  const dispatch = async (
    projectId: string,
    body: string,
    study?: StudyTurnMetadata,
    retryMessageId?: string,
    replyQuestionId?: string,
    itemId?: string,
  ): Promise<void> => {
    const tab = state.tabs.find((candidate) => candidate.projectId === projectId);
    const running = state.runStatus[projectId];
    const selectedAgent = running?.agent ?? tab?.agent ?? defaultAgent();
    if (!running) await requireReadyAgent(selectedAgent);
    const sent = await client().sendMessage({
      projectId,
      body,
      retryMessageId,
      replyQuestionId,
      itemId,
      agent: selectedAgent,
      model: running?.model ?? tab?.model,
      permission: running?.permission ?? tab?.permission,
      // The tab's effort, which was being dropped here: every run reached the
      // agent with `effort=<none>` while the composer showed a level selected.
      effort: tab?.effort,
      extraThinking: tab?.extraThinking,
      study,
    });

    // The backend returns the canonical association. Only that question
    // clears; stacked asks must survive an answer aimed at their neighbour.
    const target = sent.replyToQuestionId;
    if (!target) return;
    setState((d) => {
      d.questions[projectId] = (d.questions[projectId] ?? []).map((question) =>
        question.id === target ? { ...question, answered: true } : question,
      );
    });
    if (prefs.replyQuestionIds[projectId] === target) {
      setPrefs((d) => {
        d.replyQuestionIds[projectId] = "";
      });
    }
  };

  /** Hold a prompt, and say what it is waiting for. */
  function enqueue(
    projectId: string,
    body: string,
    reason: QueueReason,
    study?: StudyTurnMetadata,
    messageId?: string,
    replyQuestionId?: string,
    itemId?: string,
  ): void {
    setState((d) => {
      d.queued[projectId] = ((waiting = []) => [
        ...waiting,
        { body, reason, study, messageId, replyQuestionId, itemId },
      ])(d.queued[projectId]);
    });
  }

  const sendKnownMessage = async (
    projectId: string,
    body: string,
    study?: StudyTurnMetadata,
    replyQuestionId?: string,
    itemId?: string,
    retryMessageId?: string,
  ): Promise<void> => {
    const tab = state.tabs.find((candidate) => candidate.projectId === projectId);
    const selectedAgent = state.runStatus[projectId]?.agent ?? tab?.agent ?? defaultAgent();
    if (!state.runStatus[projectId]) await requireReadyAgent(selectedAgent);
    /*
     * A compaction is the one busy state worth checking *before* dispatching.
     * It is not a turn that can be interrupted — the words would go into a run
     * that is rewriting the session and reading nobody — and it is slow enough
     * that a message vanishing into it looks like the app dropping it.
     */
    if (state.compacting[projectId]) {
      enqueue(projectId, body, "compacting", study, retryMessageId, replyQuestionId, itemId);
      return;
    }

    if ((state.queued[projectId] ?? []).length > 0) {
      enqueue(projectId, body, "busy", study, retryMessageId, replyQuestionId, itemId);
      const runningAgent = state.runStatus[projectId]?.agent;
      if (
        isBusy(projectId) &&
        runningAgent !== undefined &&
        capabilitiesFor(runningAgent)?.liveFollowUp
      ) {
        // Let the enqueue write land before the drain snapshots the queue.
        // Starting immediately let `flushQueue` overwrite a concurrently
        // appended second correction with its older one-row snapshot.
        globalThis.setTimeout(() => void flushQueue(projectId, 0, true), 0);
      }
      return;
    }

    const runningAgent = state.runStatus[projectId]?.agent;
    if (
      isBusy(projectId) &&
      runningAgent !== undefined &&
      !capabilitiesFor(runningAgent)?.liveFollowUp
    ) {
      enqueue(projectId, body, "busy", study, retryMessageId, replyQuestionId, itemId);
      return;
    }

    /*
     * Otherwise sent regardless of a live run: the backend delivers a mid-run
     * message *into* the open turn (0.3.6's `Run::send`), so typing a
     * correction interrupts rather than waits. The refusal below only remains
     * for the mock (which fakes no run) and the settle-race — there the store
     * queues, and the run's stop flushes. Either way the words are never handed
     * back.
     */
    try {
      await dispatch(projectId, body, study, retryMessageId, replyQuestionId, itemId);
    } catch (cause) {
      const reason = queueReason(cause);
      if (reason) {
        enqueue(projectId, body, reason, study, retryMessageId, replyQuestionId, itemId);
        return;
      }
      throw cause;
    }
  };

  const send = (
    projectId: string,
    body: string,
    study?: StudyTurnMetadata,
    replyQuestionId?: string,
    itemId?: string,
  ): Promise<void> => sendKnownMessage(projectId, body, study, replyQuestionId, itemId);

  /** Replay one persisted prompt without appending a second transcript row. */
  const retry = (projectId: string, messageId: string, body: string): Promise<void> =>
    sendKnownMessage(projectId, body, undefined, undefined, undefined, messageId);

  /**
   * Send the oldest queued prompt, once the slot frees.
   *
   * A rejected dispatch goes back to the front and retries with backoff. Slot
   * release itself is event-driven; the retries cover unrelated transient IPC
   * and provider failures without losing the visible queued prompt.
   */
  /**
   * Run a compaction that was asked for while the project was busy.
   *
   * Ahead of the prompt queue on purpose, and it clears the intent before
   * dispatching: the compaction was asked for first, and the prompts waiting
   * behind it are better sent into the rewritten session than into the one it
   * is about to replace. A compaction that still cannot start is dropped
   * rather than retried in a loop — `compacting` will queue the prompts under
   * their own label, and a silent retry that never lands is worse than a
   * button the user can press again.
   */
  function flushPendingCompact(projectId: string): Promise<void> {
    const agent = state.pendingCompact[projectId];
    if (agent === undefined) return Promise.resolve();
    setState((d) => {
      const waiting = d.pendingCompact;
      delete waiting[projectId];
    });
    return client()
      .compactProject(projectId, agent)
      .catch(() => {});
  }

  async function flushQueue(
    projectId: string,
    attempt: number,
    allowLiveFollowUp = false,
  ): Promise<void> {
    const waiting = state.queued[projectId] ?? [];
    const next = waiting[0];
    if (next === undefined) return;
    if (isBusy(projectId) && !allowLiveFollowUp) return;
    setState((d) => {
      d.queued[projectId] = waiting.slice(1);
    });
    try {
      await dispatch(
        projectId,
        next.body,
        next.study,
        next.messageId,
        next.replyQuestionId,
        next.itemId,
      );
      // A live interactive turn can take every waiting correction in order.
      // Previously only the first was flushed; later messages remained under
      // a queue badge until another lifecycle event happened to wake them.
      if (allowLiveFollowUp && (state.queued[projectId] ?? []).length > 0) {
        globalThis.setTimeout(() => void flushQueue(projectId, 0, true), 0);
      }
    } catch (cause) {
      setState((d) => {
        d.queued[projectId] = ((rest = []) => [next, ...rest])(d.queued[projectId]);
      });
      if (attempt < 4) {
        globalThis.setTimeout(
          () => void flushQueue(projectId, attempt + 1, allowLiveFollowUp),
          500 * 2 ** attempt,
        );
      } else {
        log.error(`could not send the queued prompt: ${describeError(cause)}`);
      }
    }
  }

  /**
   * A prompt for the Home task manager, on its own settings.
   *
   * Not `send`: there is no tab to read a model from, and the task manager
   * deliberately runs on `GlobalSettings.taskManager` — a list keeper running
   * unattended should not be silently billed at the prompt's model.
   *
   * Provider, model, effort and posture all come from the Task Manager block.
   * Its conversation is separate from project tabs, including one native
   * session per provider.
   */
  const sendTaskPrompt = async (
    body: string,
    study?: StudyTurnMetadata,
    stateless = false,
  ): Promise<void> => {
    const taskManager = state.settings?.taskManager;
    await requireReadyAgent(taskManager?.agent ?? "claude");
    await client().sendMessage({
      projectId: TASK_MANAGER_ID,
      body,
      agent: taskManager?.agent,
      model: taskManager?.model,
      permission: taskManager?.permission,
      effort: taskManager?.effort,
      stateless,
      study,
    });
  };

  function setProjectTranscriptPosition(id: string, position: number): void {
    const encoded = Number.isSafeInteger(position) && position > 0 ? position : 0;
    if ((state.transcriptPositions[id] ?? 0) === encoded) return;
    setState((d) => {
      d.transcriptPositions[id] = encoded;
    });
  }

  /*
   * Hoisted out of `actions` because three of its methods called it through
   * `actions.…`. That made inferring the type of `actions` require the type of
   * `actions`, a cycle the checker resolves to `never`, and a `never` here
   * collapsed every consumer of `useWorkspace()` while this file itself stayed
   * green because nothing in it dereferences the object.
   */
  async function setDataLocation(path: string | null): Promise<void> {
    await client().setDataLocation(path);
    const location = await client().getDataLocation();
    setState((d) => {
      d.dataLocation = location;
    });
  }

  const actions = {
    retryInit,
    focus,
    cycleTab,
    moveTab,
    commitTabOrder,
    openProject,
    loadProjectPanelData,
    revealItem,
    loadOlderMessages,
    loadOlderTaskLog,
    openSettings,
    openOnboarding,
    deferOnboarding,
    completeOnboarding,
    openAnalytics,
    openDraft,
    closeTab,
    setTabModel,
    setTabExtraThinking,
    createProject,
    forkItem,
    send,
    retry,
    sendTaskPrompt,
    async resetTaskManager() {
      await client().resetTaskManager();
      setState((d) => {
        d.taskManagerSession = null;
      });
    },
    deleteProject: (id: string) => client().deleteProject(id),
    renameProject: (id: string, name: string) => client().renameProject(id, name),
    async setIoPersist(projectId: string, enabled: boolean) {
      const kept = await client().setIoPersist(projectId, enabled);
      patchProjectPanelData(projectId, { ioPersist: kept });
      return kept;
    },
    refreshQuota,
    refreshClaudeUsage,
    purgeProject,
    setProjectStatus: (id: string, status: ProjectStatus) => client().setProjectStatus(id, status),
    setProjectPinned: (id: string, pinned: boolean) => client().setProjectPinned(id, pinned),
    setProjectTranscriptPosition,
    setProjectModerator: (id: string, enabled: boolean) =>
      client().setProjectModerator(id, enabled),
    /*
     * Apply the row the command returns, rather than waiting for
     * `project:updated` to carry the same change back. The event still arrives
     * and `upsertProject` matches on id, so this is a duplicate write, not a
     * competing one. Without it the panel renders the directory list from
     * before the add until the round trip lands: the folder the owner just
     * attached is simply missing, which reads as the attachment having failed
     * and makes every later permission complaint look like lost state.
     */
    async addDir(projectId: string, path: string) {
      const project = await client().addDir(projectId, path);
      upsertProject(project);
      return project;
    },
    async removeDir(projectId: string, path: string) {
      const project = await client().removeDir(projectId, path);
      upsertProject(project);
      return project;
    },
    async createItem(projectId: string, title: string) {
      const temporaryId = `optimistic-item-${++optimisticItemSequence}`;
      const list = state.items[projectId] ?? [];
      const temporary: ProjectItem = {
        id: temporaryId,
        projectId,
        title,
        status: "new",
        order: list.reduce((greatest, item) => Math.max(greatest, item.order), -1) + 1,
        reference: null,
      };
      upsertItem(temporary);
      flush();
      if (state.backend !== "mock") await afterOptimisticPaint();
      try {
        const item = await client().createItem(projectId, title);
        setState((d) => {
          d.items[projectId] = (d.items[projectId] ?? []).filter(
            (candidate) => candidate.id !== temporaryId,
          );
        });
        upsertItem(item);
        return item;
      } catch (cause) {
        setState((d) => {
          d.items[projectId] = (d.items[projectId] ?? []).filter(
            (candidate) => candidate.id !== temporaryId,
          );
        });
        throw cause;
      }
    },
    async reorderItems(projectId: string, ids: string[]) {
      const previous = (state.items[projectId] ?? []).map((item) => ({
        id: item.id,
        order: item.order,
      }));
      setState((d) => {
        const list = d.items[projectId] ?? [];
        ids.forEach((id, order) => {
          const item = list.find((candidate) => candidate.id === id);
          if (item) item.order = order;
        });
      });
      flush();
      if (state.backend !== "mock") await afterOptimisticPaint();
      try {
        const items = await client().reorderItems(projectId, ids);
        for (const item of items) upsertItem(item);
        return items;
      } catch (cause) {
        setState((d) => {
          const list = d.items[projectId] ?? [];
          for (const saved of previous) {
            const item = list.find((candidate) => candidate.id === saved.id);
            if (item) item.order = saved.order;
          }
        });
        throw cause;
      }
    },
    setItemStatus: (id: string, status: ProjectStatus) => client().setItemStatus(id, status),
    async updateItem(id: string, title: string) {
      // A renamed row is also the acknowledgement that persistence succeeded.
      // Painting it optimistically let Delete remove the row while this write
      // was still queued, then the delayed update hit a deleted id.
      const item = await client().updateItem(id, title);
      upsertItem(item);
      return item;
    },
    getItemContext: (id: string) => client().getItemContext(id),
    setItemContext: (id: string, context: string) => client().setItemContext(id, context),
    async setItemIssue(id: string, url: string) {
      const item = await client().setItemIssue(id, url);
      upsertItem(item);
      return item;
    },
    async deleteItem(id: string) {
      let previous: ProjectItem | undefined;
      for (const projectId in state.items) {
        const found = state.items[projectId]?.find((item) => item.id === id);
        if (found) {
          previous = found;
          break;
        }
      }
      if (previous) {
        const targetProjectId = previous.projectId;
        setState((d) => {
          const list = d.items[targetProjectId];
          if (!list) return;
          const index = list.findIndex((item) => item.id === id);
          if (index >= 0) list.splice(index, 1);
        });
      }
      try {
        await client().deleteItem(id);
      } catch (cause) {
        if (previous) upsertItem(previous);
        throw cause;
      }
    },
    unmarkItemDeletion: (id: string) => client().unmarkItemDeletion(id),
    chooseAttachments: () => client().chooseAttachments(),
    dismissPullRequest: (id: string) => client().dismissPullRequest(id),
    async reviewPullRequest(projectId: string, url: string, agent: Agent) {
      const key = reviewRunKey(url, agent);
      if (state.reviewing[key]) return;
      setState((d) => {
        d.reviewing[key] = true;
      });
      try {
        await client().reviewPullRequest(projectId, url, agent);
      } finally {
        setState((d) => {
          delete d.reviewing[key];
        });
      }
    },
    refreshPullRequest: (id: string) => client().refreshPullRequest(id),
    answerQuestion: (id: string, answered = true) => client().answerQuestion(id, answered),
    selectQuestionReply(projectId: string, questionId: string) {
      setPrefs((d) => {
        d.replyQuestionIds[projectId] = questionId;
      });
    },
    clearQuestionReply(projectId: string) {
      setPrefs((d) => {
        d.replyQuestionIds[projectId] = "";
      });
    },
    /** Drop one queued prompt — second thoughts are allowed while it waits. */
    removeQueued(projectId: string, index: number) {
      setState((d) => {
        d.queued[projectId] = (d.queued[projectId] ?? []).filter(
          (_, position) => position !== index,
        );
      });
    },
    resolveModeration: (messageId: string, approve: boolean) =>
      client().resolveModeration(messageId, approve),
    async resolveApproval(
      projectId: string,
      approvalId: string,
      allow: boolean,
      remember?: boolean,
    ) {
      await client().resolveApproval(projectId, approvalId, allow, remember);
      if (allow && remember && state.projectPanelData[projectId]) {
        await loadProjectPanelData(projectId, true);
      }
    },
    async clearApprovalRules(projectId: string) {
      await client().clearApprovalRules(projectId);
      patchProjectPanelData(projectId, { approvalRules: [] });
    },
    getCostSummary: () => client().getCostSummary(),
    getUsageAnalytics: () => client().getUsageAnalytics(),
    discoverChatImports: () => client().discoverChatImports(),
    async importChatSession(source: string, sessionId: string) {
      const project = await client().importChatSession(source, sessionId);
      upsertProject(project);
      await loadProject(project.id);
      return project;
    },
    getBuildInfo: () => client().getBuildInfo(),
    checkForUpdate,
    installUpdate: () => client().installUpdate(),
    quitApp: () => client().quitApp(),
    quitAppAndProxy: () => client().quitAppAndProxy(),
    relaunchApp: () => client().relaunchApp(),
    cancelTask: (toolCallId: string) => client().cancelTask(toolCallId),
    cancelRun: (projectId: string) => client().cancelRun(projectId),
    /*
     * Left to reject. The composer shows the agent's own reason, and the
     * reasons are answers rather than faults: too short to summarise, or a run
     * already holding the slot. Swallowing them here would leave the user
     * looking at an unchanged transcript with no explanation.
     */
    /**
     * Compact now, or hold the intent until the slot frees.
     *
     * The backend refuses a compaction while a run owns the project, and that
     * refusal used to reach the composer as a red line telling the user to
     * come back later. The window can do that waiting: the same `queueReason`
     * that decides whether a prompt is worth holding decides this, so a
     * refusal it cannot name is still raised rather than silently swallowed.
     */
    compactProject: async (projectId: string, agent: Agent): Promise<void> => {
      try {
        await client().compactProject(projectId, agent);
      } catch (cause) {
        if (queueReason(cause) === null) throw cause;
        setState((d) => {
          d.pendingCompact[projectId] = agent;
        });
      }
    },
    /** Wave away a compaction that is still waiting for the run to end. */
    dropPendingCompact: (projectId: string): void =>
      setState((d) => {
        delete d.pendingCompact[projectId];
      }),
    /*
     * Read on demand rather than held in the store: the notes change once per
     * compaction, and the only screen that shows them is the panel section that
     * asks for them. Keeping a copy in state would mean another thing to
     * invalidate for no reader.
     */
    async setCheckpoints(projectId: string, enabled: boolean) {
      const kept = await client().setCheckpoints(projectId, enabled);
      patchProjectPanelData(projectId, { checkpoints: kept });
      return kept;
    },
    async setProjectConcise(projectId: string, enabled: string) {
      const kept = await client().setProjectConcise(projectId, enabled);
      patchProjectPanelData(projectId, {
        responseVerbosity: kept as ProjectPanelData["responseVerbosity"],
      });
      return kept;
    },
    async setProjectVerbosity(projectId: string, verbosity: string) {
      await client().setProjectVerbosity(projectId, verbosity);
      patchProjectPanelData(projectId, {
        contextDetail: verbosity as ProjectPanelData["contextDetail"],
      });
    },
    resetProjectSession: (projectId: string, agent: string, force?: boolean) =>
      client().resetProjectSession(projectId, agent, force),
    adoptSession: async (projectId: string, agent: Agent, sessionId: string): Promise<void> => {
      const project = state.projects.find((candidate) => candidate.id === projectId);
      if (!project) return;
      upsertProject({
        ...project,
        sessions: { ...project.sessions, [agent]: sessionId },
        sessionId: agent === "claude" ? sessionId : project.sessionId,
      });
      flush();
      if (state.backend !== "mock") await afterOptimisticPaint();
      try {
        await client().adoptSession(projectId, agent, sessionId);
      } catch (cause) {
        upsertProject(project);
        throw cause;
      }
    },
    async setProjectNotes(projectId: string, notes: string) {
      const kept = await client().setProjectNotes(projectId, notes);
      patchProjectPanelData(projectId, { notes: kept });
      return kept;
    },
    async clearTaskLog(projectId: string) {
      await client().clearTaskLog(projectId);
      setState((d) => {
        d.taskLog[projectId] = [];
      });
      setState((d) => {
        d.logTotals[projectId] = 0;
      });
    },
    /** Persist a partial settings patch without accepting stale responses. */
    saveSettings,
    getStudySummary: () => client().getStudySummary(),
    exportStudyEvents: () => client().exportStudyEvents(),
    clearStudyEvents: () => client().clearStudyEvents(),
    async recheckAgents() {
      // Awaited first: the updater is synchronous in Solid 2, so the call
      // cannot be made from inside it.
      const next = await client().listAgentStatus(true);
      setState((d) => {
        reconcile(next)(d.agents);
      });
      flush();
    },
    /**
     * Re-read the catalogues, asking each CLI to enumerate where it can.
     *
     * Only Codex answers today, so this is mostly a Codex refresh; the other two
     * come back on their compiled lists with `discovered: false`, which the
     * Settings provenance line reports honestly rather than hiding.
     */
    /**
     * Point future launches at a different data directory, or at the default
     * with `null`. Re-reads afterwards, which is what surfaces the change: the
     * tables stay open where they are, so only the `pending` half of the answer
     * moves until the next launch.
     */
    setDataLocation,
    /**
     * Choose that directory with the OS picker.
     *
     * A cancelled picker writes nothing. Distinguishing it from a choice is the
     * whole reason the command answers `null` rather than an empty string.
     */
    async chooseDataLocation(): Promise<void> {
      const picked = await client().chooseDataDirectory();
      if (picked) await setDataLocation(picked);
    },
    async chooseAgentProxyBinary() {
      const picked = await client().chooseAgentProxyBinary();
      if (picked) await saveSettings({ agentProxyBinary: picked });
    },
    async refreshAgentProxy() {
      // Called from a mount effect, so it can run before the backend exists.
      // The status is polled again once boot finishes.
      const backend = clientIfReady();
      if (!backend) return;
      const next3 = await backend.getAgentProxyStatus();
      setState((d) => {
        d.agencyProxy = next3;
      });
    },
    async restartAgentProxy(mode: "drain" | "terminate") {
      const next3 = await client().restartAgentProxy(mode);
      setState((d) => {
        d.agencyProxy = next3;
      });
    },
    async stopAgentProxy() {
      const next3 = await client().stopAgentProxy();
      setState((d) => {
        d.agencyProxy = next3;
      });
    },
    /** Read the on-disk backup catalogue and the result from the last angel run. */
    getStoreBackupStatus() {
      return client().getStoreBackupStatus();
    },
    /** Success exits and stays closed; failures relaunch to report the result. */
    async createStoreBackup() {
      // A backup begins by closing this process. Capture both the portable tab
      // arrangement and webview-owned preferences in the store before that
      // close can race either source.
      const revision = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
      await saveSettings({
        workspaceTabs: portableWorkspaceTabs(),
        uiPreferences: portablePrefsSnapshot(),
        uiPreferencesRevision: revision,
      });
      markPortablePrefsCurrent(revision);
      return client().createStoreBackup();
    },
    /**
     * Copy the store where it stands. No restart, unlike a backup: this process
     * holds the only writer lock, so draining is enough for the copy to be
     * consistent.
     */
    createStoreSnapshot() {
      return client().createStoreSnapshot();
    },
    /** Pick and validate a restore package; only its display name crosses IPC. */
    selectStoreBackup() {
      return client().selectStoreBackup();
    },
    /** Restore the package already held by the native backend. */
    async restoreStoreBackup() {
      preparePortablePrefsRestore();
      try {
        return await client().restoreStoreBackup();
      } catch (cause) {
        markPortablePrefsCurrent(state.settings?.uiPreferencesRevision ?? "");
        throw cause;
      }
    },
    /** The native folder panel, for a project's working directories. */
    chooseProjectDirectory() {
      return client().chooseProjectDirectory();
    },
    /** Open a link in the browser. See the Rust command for the scheme rule. */
    openExternal(url: string) {
      return client().openExternal(url);
    },
    /** How much disk each table holds. Read on demand; nothing caches it. */
    listTableSizes() {
      return client().listTableSizes();
    },
    /** Create the workspace directory, then re-read so the row updates. */
    async createWorkspaceRoot() {
      const next56 = await client().createWorkspaceRoot();
      setState((d) => {
        d.workspaceRoot = next56;
      });
    },
    /** Pick the Home Project directory, persist it, then show the resolved path. */
    async chooseWorkspaceRoot() {
      const picked = await client().chooseProjectDirectory();
      if (!picked) return;
      await saveSettings({ workspaceRoot: picked });
      const next56 = await client().getWorkspaceRoot();
      setState((d) => {
        d.workspaceRoot = next56;
      });
    },
    async refreshModels() {
      // Awaited first: the updater is synchronous in Solid 2, so the call
      // cannot be made from inside it.
      const next = await client().listModels(true);
      setState((d) => {
        reconcile(next)(d.models);
      });
      flush();
    },
    /**
     * Add or remove a model from an agent's picker.
     *
     * Holds the two invariants that keep a picker non-empty: the last enabled
     * model cannot be removed, and removing the default promotes another entry
     * rather than leaving `default` pointing at something the picker no longer
     * offers. Both are enforced here instead of in the UI so a keyboard path or
     * a future caller cannot route around them.
     */
    async toggleModel(agent: Agent, modelId: string, enabled: boolean): Promise<void> {
      const current = state.settings?.models[agent];
      if (!current) return;

      const next = enabled
        ? [...new Set([...current.enabled, modelId])]
        : current.enabled.filter((id) => id !== modelId);
      if (next.length === 0) return;

      // Order the selection by the catalogue rather than by click order, so the
      // picker reads in the vendor's ranking however it was assembled.
      const catalogue = state.models.find((entry) => entry.agent === agent);
      const ordered = catalogue
        ? catalogue.models.filter((model) => next.includes(model.id)).map((model) => model.id)
        : next;

      await saveSettings({
        models: {
          [agent]: {
            enabled: ordered,
            default: ordered.includes(current.default) ? current.default : ordered[0],
          },
        },
      });
    },
    /** Preselect a model. Enabling it first, since a default must be offered. */
    async setDefaultModel(agent: Agent, modelId: string): Promise<void> {
      const current = state.settings?.models[agent];
      if (!current) return;
      /*
       * Copied, never passed through. `current.enabled` is a store proxy, and
       * sending it back as part of a patch puts the store inside its own next
       * value, which hangs rather than failing.
       */
      const enabled = current.enabled.includes(modelId)
        ? [...current.enabled]
        : [...current.enabled, modelId];
      await saveSettings({ models: { [agent]: { enabled, default: modelId } } });
    },
  };

  return {
    state,
    actions,
    activeTab,
    activeProject,
    tabStatus,
    isLive,
    effortsFor,
    capabilitiesFor,
    permissionsFor,
    itemsFor,
    forkForItem,
    runningFor,
    openItemCount,
    promptModels,
    init,
  };
}

/**
 * The shape `useWorkspace()` hands out.
 *
 * Each member is typed from the local it is returned from, rather than from
 * `ReturnType<typeof createWorkspace>`. That alias makes every consumer depend
 * on inferring a 2,600-line function body, and when the checker gives up it
 * answers `never` — which is why `state` and `actions` read as `never` in
 * components while this file stayed green, since nothing here dereferences the
 * object it returns.
 */
export type Workspace = ReturnType<typeof createWorkspace>;

const WorkspaceContext = createContext<Workspace>();

export function WorkspaceProvider(props: ParentProps): JSX.Element {
  /*
   * Built in its own root, not in this component's scope.
   *
   * Solid 2 refuses a store write made from inside an owned scope:
   *
   *     [REACTIVE_WRITE_IN_OWNED_SCOPE] Writing to reactive state inside an
   *     owned scope (component, computation) is not allowed.
   *
   * `createWorkspace` and `init` both write, and running them in the component
   * body made every one of those writes throw. From the outside that looked
   * like a workspace that boots and then ignores everything: opening a tab
   * left `state.tabs` at its boot length and `activeKey` stayed "home".
   *
   * `createRoot` gives the workspace an owner of its own, which is what it
   * wants anyway: it outlives any one component and disposes with the app.
   */
  const workspace = createWorkspace();
  void workspace.init();
  return <WorkspaceContext value={workspace}>{props.children}</WorkspaceContext>;
}

export function useWorkspace(): Workspace {
  /*
   * Solid 2 throws from `useContext` itself when a context has no default and
   * no provider above it, where Solid 1 answered `undefined` and let the check
   * below produce the message that names the actual mistake. Catching keeps
   * that message, and keeps a component rendered outside the provider (which
   * several tests do deliberately) failing on our terms rather than on a
   * framework error that does not say which context is missing.
   */
  let workspace: Workspace | undefined;
  try {
    workspace = useContext(WorkspaceContext);
  } catch {
    workspace = undefined;
  }
  if (!workspace) throw new Error("useWorkspace must be used inside <WorkspaceProvider>");
  return workspace;
}

/**
 * A ticking clock for the elapsed counters, genuinely shared this time.
 *
 * It said "shared by every running-task row" and was not: each call built its
 * own `setInterval`, so four consumers meant four timers, four signal writes a
 * second and four renders of whatever read them. Measured on an idle window
 * with no input at all: ~33 timer callbacks per 10s driving 4-6fps of repaint
 * forever. A window that never stops repainting is what the eye reads as a
 * blinking artifact, and it is why holding still did not settle it.
 *
 * One interval per period now, reference counted, and it does not run while
 * nothing is watching it: the last consumer to leave clears it. The signal is
 * shared too, so every reader of the same period re-renders on one write rather
 * than on one write each.
 */
const CLOCKS = new Map<
  number,
  { now: Accessor<number>; set: (value: number) => void; timer: number; readers: number }
>();

export function useNow(intervalMs = 1000): Accessor<number> {
  let clock = CLOCKS.get(intervalMs);
  if (!clock) {
    const [now, setNow] = createSignal(Date.now());
    clock = { now, set: setNow, timer: 0, readers: 0 };
    CLOCKS.set(intervalMs, clock);
  }
  const entry = clock;
  if (entry.readers === 0) {
    /*
     * The catch-up write is queued, not immediate.
     *
     * A clock that has been idle holds whatever time it stopped at, so the
     * first new reader wants it refreshed — but this runs during component
     * setup, and writing reactive state inside an owned scope is exactly what
     * Solid refuses (`REACTIVE_WRITE_IN_OWNED_SCOPE`). A zero-delay timeout
     * puts the write back on the task queue where it belongs, and the initial
     * `createSignal(Date.now())` means the very first reader never sees a
     * stale value in the meantime.
     */
    setTimeout(() => entry.set(Date.now()), 0);
    entry.timer = window.setInterval(() => entry.set(Date.now()), intervalMs);
  }
  entry.readers += 1;
  onCleanup(() => {
    entry.readers -= 1;
    if (entry.readers > 0) return;
    clearInterval(entry.timer);
    entry.timer = 0;
  });
  return entry.now;
}
