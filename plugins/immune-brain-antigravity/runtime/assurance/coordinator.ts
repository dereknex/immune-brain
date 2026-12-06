// Host-neutral foreground Assurance coordination.
//
// Deterministic QA runs to completion inside the caller's Tool execution. A
// successful QA pass creates one short-lived Host Review reservation; the
// Parent invokes a foreground reviewer and submit_review consumes its
// structured verdict. No lifecycle work survives a Tool call except the
// evidence reservation.

export { ASSURANCE_STALL_MS, QA_DRIFT_NOTE, QA_DRIFT_PATH_LIMIT, QA_FAILURE_KINDS, QA_JOB_OVERHEAD_SECONDS, QA_JOB_TIMEOUT_SECONDS, QA_MAX_IDENTICAL_FAILURES, QA_MAX_JOB_TIMEOUT_SECONDS, QA_MIN_JOB_TIMEOUT_SECONDS, QA_PREPARE_REPRODUCTION_NOTE, QA_PREPARE_STDERR_TAIL_BYTES, QaPreparationError, REVIEW_DISPATCH_TIMEOUT_MS, REVIEW_PREPARATION_TIMEOUT_MS, REVIEW_TIMING_PROFILES, REVIEW_VERDICT_VALIDATION_TIMEOUT_MS, TRACKER_PROJECTION_FAILURE, buildReviewBrief, buildReviewPrompt, buildReviewVerificationPacket, classifyReviewWorkload, deliveryOf, deriveAssuranceRecovery, deriveGithubTerminalProjectionInput, deriveQaJobTimeoutMs, prepareReviewVerificationDispatch, projectTaskStatus, projectTerminalTrackerState, qaDiagnosticMetadata, qaFailureKindForOutcome, qaPrepareObservation, qaPrepareObservationMetadata, qaPrepareStderrTail, reviewAdvisoryRecords, reviewReworkFindings, reviewTurnBudget, selectReviewVerifierModel, snapshotDigest } from "./coordinator_support";
export type { ActiveAssuranceState, AssuranceAdvanceResult, AssuranceCoordinatorPorts, AssuranceCorrelation, AssuranceDelivery, AssuranceRecovery, AssuranceRole, AssuranceSubmitReviewResult, AssuranceTimings, AssuranceVerdict, ChildReviewResult, ForegroundToolUpdate, GithubTerminalProjectionInput, HostContext, QaCheckDiagnostic, QaDeliveryConditions, QaFailureKind, QaPreparationReason, QaPrepareObservation, QaVerificationProgress, QaVerificationProgressInput, ReviewBriefFacts, ReviewCounterEvidence, ReviewIncompleteOutcome, ReviewRevisionIdentity, ReviewSubmissionOptions, ReviewTimingProfile, ReviewVerificationPacket, ReworkConvergence, SnapshotDescriptor, StatusProjectionResult, StatusProjectionWarning, TaskIntentRead, TaskRecordRead, TaskTombstone, VerificationReadyResult } from "./coordinator_support";
export { compareReservationSnapshot, consumeReviewVerification, invocationRegistry, parseAssuranceVerdict, parseChildVerdict, parseReviewVerification, reservationStillValid } from "./coordinator_verdict";
export type { ReservationSnapshot, ReviewVerificationResult } from "./coordinator_verdict";
export { AssuranceCoordinator } from "./coordinator_core";
