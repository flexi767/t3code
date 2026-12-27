export const SLOW_ROUTINE_SPAN_NANOS = 10_000_000n;

/** Keep one in 256 even for fast, successful routine work. */
export const keepRoutineSample = (spanId: string) => spanId.endsWith("00");

export const ROUTINE_ATTRIBUTE = "t3.trace.routine";
/** Marks high-volume bookkeeping spans the local trace file may sample. SQLite spans count without it. */
export const routineSpan = { [ROUTINE_ATTRIBUTE]: true } as const;

/**
 * Bookkeeping spans of every request and event, more than half of the local trace file. Listed
 * here rather than tagged at each definition, which would re-indent those functions.
 */
export const ROUTINE_SPAN_NAMES: ReadonlySet<string> = new Set([
  "EnvironmentAuth.authenticateMcpClient",
  "McpHttpServer.McpClientAuthenticator.authenticate",
  "McpHttpServer.authenticateRequest",
  "OrchestratorMcpService.loadCaller",
  "OrchestratorMcpService.loadReadableThread",
  "OrchestratorV2.getRunCount",
  "OrchestratorV2.getThreadRecords",
  "OrchestratorV2.getThreadShell",
  "OrchestratorV2.getTimelinePage",
  "OrchestratorV2.listActiveThreadPage",
  "ProjectService.getById",
  "ProjectService.hydrate",
  "ProjectService.syncFolders",
  "ProjectionStore.decodeShellSnapshot",
  "ProjectionStore.decodeShells",
  "ProjectionStore.listActiveThreadPage",
  "ProjectionStore.openLocalTimeline",
  "ProjectionStore.pendingBackgroundDataByThreadId",
  "ProjectionStore.readCanonicalProjection",
  "ProjectionStore.readLocalTimelinePage",
  "ProjectionStore.readShellRows",
  "ProjectionStore.readShellSnapshotRows",
  "ProjectionStore.shellForkCounts",
  "SessionStore.verify",
  "SqliteClient.withAtomicBatches",
  "ThreadManagementService.getRunCount",
  "ThreadManagementService.getThreadRecords",
  "ThreadManagementService.getTimelinePage",
  "orchestrationV2.EventSink.providerBatch",
  "orchestrationV2.EventSink.write",
  "orchestrationV2.ProviderCommitBatch.flush",
  "ws.orchestrationV2.projectShellItems",
]);
