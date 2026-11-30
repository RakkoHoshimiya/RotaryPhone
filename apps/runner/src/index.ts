/**
 * Runner package entry.
 *
 * The runner owns the child processes that host native harnesses, so the JSONL
 * transport lives here rather than in contracts: it is an implementation, not a
 * shared vocabulary.
 */
export {
  JsonlConnection,
  JsonlClosedError,
  JsonlProtocolError,
  JsonlTimeoutError,
  RpcError,
  type EnvelopeMode,
  type JsonlConnectionOptions,
  type JsonlErrorPayload,
  type JsonlLogger,
  type JsonlNotification,
  type JsonlRequest,
  type JsonlSink,
  type NotificationListener,
  type RequestHandler,
} from "./harness/jsonl.ts";

export {
  JsonlFramer,
  DEFAULT_MAX_LINE_BYTES,
  type FrameError,
  type FrameErrorKind,
  type FramerHandlers,
} from "./harness/jsonl-framer.ts";

export {
  StreamClaimError,
  claimStream,
  releaseAllStreams,
  streamHolder,
} from "./harness/exclusive-stream.ts";

export {
  AcpSdkConnection,
  type AcpSdkConnectionOptions,
} from "./harness/acp-sdk.ts";

export type { HarnessConnection } from "./harness/jsonl.ts";

export {
  startCodexTurn,
  interruptCodexTurn,
  resetCodexTurns,
  codexTurnLateEvents,
  codexTurnBroker,
  CodexTurnError,
  CodexInterruptTimeoutError,
  DEFAULT_TURN_TIMEOUT_MS,
  DEFAULT_INTERRUPT_TIMEOUT_MS,
  DEFAULT_WAIT_FOR_START_MS,
} from "./harness/codex/turn.ts";
export type {
  CodexTurn,
  CodexTurnInput,
  CodexTurnOptions,
  CodexTurnOutcome,
  CodexTurnState,
  CodexTurnEndedBy,
} from "./harness/codex/turn.ts";
export {
  startDeepseekPrompt,
  cancelDeepseekPrompt,
  closeDeepseekSession,
  resetDeepseekPrompts,
  deepseekPromptLateEvents,
  mapStopReason,
  isAcpStopReason,
  ACP_STOP_REASONS,
  DeepseekPromptError,
  DeepseekCancelTimeoutError,
  DEFAULT_PROMPT_TIMEOUT_MS,
  DEFAULT_CANCEL_TIMEOUT_MS,
} from "./harness/deepseek/prompt.ts";
export type {
  DeepseekPrompt,
  DeepseekPromptInput,
  DeepseekPromptOptions,
  DeepseekPromptOutcome,
  DeepseekPromptState,
  DeepseekPromptEndedBy,
  DeepseekPromptDelivery,
  DeepseekPromptFailure,
  AcpStopReason,
  CloseSessionResult,
} from "./harness/deepseek/prompt.ts";
export {
  registerCodexApprovals,
  listCodexApprovals,
  onCodexApproval,
  respondApproval,
  resetCodexApprovals,
  codexApprovalReceipts,
  toApprovalEvent,
  isApprovalMethod,
  CodexApprovalError,
  CODEX_APPROVAL_METHODS,
  UNSUPPORTED_CODEX_REQUESTS,
  APPROVAL_DECISIONS,
  WIDENING_NATIVE_DECISIONS,
  DEFAULT_APPROVAL_TIMEOUT_MS,
} from "./harness/codex/approval.ts";
export type {
  CodexApprovalMethod,
  CodexApprovalRequest,
  CodexApprovalReceipt,
  CodexApprovalFailure,
  CodexApprovalOptions,
  ApprovalDecision,
} from "./harness/codex/approval.ts";
export {
  registerAcpApprovals,
  listAcpApprovals,
  onAcpApproval,
  respondPermission,
  respondPermissionWithOption,
  cancelSessionApprovals,
  resetAcpApprovals,
  acpApprovalReceipts,
  toAcpApprovalEvent,
  readPermissionOptions,
  selectOption,
  AcpApprovalError,
  ACP_PERMISSION_METHOD,
  PERMISSION_OPTION_KINDS,
  PERMANENT_OPTION_KINDS,
  PERMISSION_DECISIONS,
  DEFAULT_PERMISSION_TIMEOUT_MS,
} from "./harness/deepseek/approval.ts";
export type {
  AcpPermissionOption,
  AcpApprovalRequest,
  AcpApprovalReceipt,
  AcpApprovalFailure,
  AcpApprovalOptions,
  AcpApprovalDelivery,
  PermissionDecision,
  PermissionOptionKind,
  PermissionOutcome,
} from "./harness/deepseek/approval.ts";

// -- instance adapter routing (RP-H10) ---------------------------------------
export {
  buildAdapter,
  envelopeFor,
  missingCapabilities,
  HarnessAdapterError,
  UnknownHarnessKindError,
  TransportMismatchError,
  WorkspaceMismatchError,
  CapabilityMissingError,
  InstanceNotDispatchableError,
  SUPPORTED_KINDS,
  ENVELOPE_MODE,
  DEFAULT_MODEL_CONFIG_ID,
} from "./harness/registry.ts";
export type {
  AdapterSnapshot,
  AdapterWorkspace,
  AdapterTransport,
  BuildAdapterOptions,
  AdapterFailure,
} from "./harness/registry.ts";

export {
  MIRROR_FAILURES,
  DEFAULT_MAX_OUTPUT_BYTES,
  DEFAULT_TIMEOUT_MS,
  GitMirrorError,
  GitMirror,
  assertAllowedRef,
  assertRepository,
  mirrorPathFor,
  buildEnvironment,
  credentialArgs,
  isolationArgs,
  createGitRunner,
  createGitMirror,
} from "./git/mirror.ts";
export type {
  MirrorFailure,
  MirrorRepository,
  GitCommand,
  GitResult,
  GitRunner,
  MirrorOptions,
  ResolvedRef,
  BaselineSink,
} from "./git/mirror.ts";

export {
  WORKSPACE_FAILURES,
  WorkspaceError,
  WorkspacePreparer,
  createWorkspacePreparer,
} from "./git/workspace.ts";
export type {
  WorkspaceFailure,
  WorkspaceManifest,
  PreparedWorkspace,
  PrepareWorkspaceInput,
  WorkspaceOptions,
} from "./git/workspace.ts";

export {
  OciError,
  OciSupervisor,
  LABEL_FENCE,
  LABEL_JOB,
  LABEL_MANAGED,
  LABEL_RUN_ID,
  JOB_ID_PATTERN,
  assertFence,
  assertJobId,
  assertJobSpec,
  assertMountAllowed,
  assertProfile,
  buildCreateArgs,
  containerName,
  createOciSupervisor,
  loadProfile,
} from "./supervisor/oci.ts";
export type {
  CommandResult,
  CommandRunner,
  CommandSpec,
  JobContainer,
  JobIdentity,
  JobInspector,
  JobProfile,
  JobSpec,
  MountRequest,
  OciFailure,
  OciOptions,
} from "./supervisor/oci.ts";

export {
  CHANGE_FAILURES,
  ChangeCollector,
  ChangeError,
  assertSha as assertChangeSha,
  collectChanges,
  createChangeCollector,
  normaliseRepoPath,
  parseRawDiff,
  parseStatus,
  pathInScope,
  readArgs as changeReadArgs,
  splitNullSeparatedPaths,
  statusLetters,
} from "./git/changes.ts";
export type {
  ChangeFailure,
  ChangeOptions,
  ChangeSet,
  CollectChangesInput,
  FileChange,
} from "./git/changes.ts";

export {
  assertProbeNonce,
  classifyProbeError,
  createProbe,
  DEFAULT_PROBE_TIMEOUT_MS,
  observedCapabilities,
  probe,
  probeConfigHash,
  PROBE_AUTH_STATES,
  PROBE_FAILURES,
  PROBE_REASON_CODES,
  PROBE_STATUSES,
  redact,
  verifyProbeConfigHash,
} from "./harness/probe.ts";
export type {
  ProbeAuth,
  ProbeCleanup,
  ProbeFailure,
  ProbeHost,
  ProbeModel,
  ProbeOptions,
  ProbeReasonCode,
  ProbeResult,
  ProbeStatus,
  ProbeTransport,
  ProbeVersion,
  ProbeWorkspace,
} from "./harness/probe.ts";

// Progress summarisation (RP-R01): turns observed activity, a bounded
// self-report and file observations into one auditable progress line. The
// trust level of every claim travels with it.
export {
  clip,
  corroborate,
  inferStage,
  isProgressReport,
  ProgressError,
  PROGRESS_SOURCES,
  PROGRESS_STAGES,
  STAGE_LABELS,
  summarizeProgress,
  summariseProgress,
  validateSelfReport,
} from "./reporting/summarize.ts";
export type {
  ActivityRecord,
  Checkpoint,
  Citation,
  Claim,
  FileObservations,
  HeartbeatState,
  ObservedChange,
  ProgressReport,
  ProgressSource,
  ProgressStage,
  SelfReport,
  SummariseOptions,
} from "./reporting/summarize.ts";

// Task brief (RP-G06): the read-only manifest and the prompt cut from it. The
// paths and permissions in here come from the approved snapshot, never from the
// order text.
export {
  assembleTaskManifest,
  assertWorkspaceRelative,
  buildResultFormat,
  clipText,
  DEFAULT_PROMPT_BUDGET_CHARS,
  freezeManifest,
  MANIFEST_RULES,
  MANDATORY_SECTIONS,
  MIN_PROMPT_BUDGET_CHARS,
  renderManifestFile,
  SECTION_LIMITS,
  SECTION_ORDER,
  SECTION_TITLES,
  sha256Hex,
  SHRINK_ORDER,
  TASK_MANIFEST_FAILURES,
  TASK_MANIFEST_VERSION,
  TaskManifestError,
  verifyBaseSha,
  verifyDocuments,
} from "./runtime/task-manifest.ts";
export type {
  ApprovedDocumentBody,
  AssembleOptions,
  ClippedText,
  ResultFormat,
  SectionAudit,
  SectionKey,
  TaskManifest,
  TaskManifestFailure,
  TaskManifestResult,
  TaskSpec,
  TaskSpecDocument,
  VerifiedDocument,
  VerifiedInputs,
  VerifyDocumentsResult,
  VerifyOptions,
} from "./runtime/task-manifest.ts";

// Run journal (RP-G04): intent recorded before the act, outbound events numbered
// once so a reconnect replays the original sequence.
export {
  containsSecret,
  JOURNAL_EVENTS,
  JOURNAL_FAILURES,
  JOURNAL_PHASES,
  JOURNAL_VERSION,
  Journal,
  JournalError,
  journalDirectory,
  readIntents,
  redact as redactJournalPayload,
} from "./runtime/journal.ts";
export type {
  JournalAppendResult,
  JournalEventKind,
  JournalFailure,
  JournalOptions,
  JournalPayload,
  JournalPending,
  JournalPhase,
  JournalRecord,
  JournalRecordKind,
  JournalSnapshot,
  JournalState,
} from "./runtime/journal.ts";
