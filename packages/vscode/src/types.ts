import type {
  ConflictStrategy,
  HistoryCommitNode,
  LoadedProject,
  LoadedStage,
  SnapshotDiffItem,
  SnapshotDiffResult,
  StepikBasedSubmission,
} from '@hyperskill-anywhere/core';

export type ConflictSetting = 'prompt' | ConflictStrategy;

export interface ExtensionConfig {
  autoSaveSnapshot: boolean;
  autoSubmitOnPass: boolean;
  defaultConflictStrategy: ConflictSetting;
  historyPageSize: number;
}

export interface SnapshotUriParams {
  commitHash: string;
  relPath: string;
  mode: 'snapshot' | 'empty';
}

export interface SubmissionUriParams {
  submissionId: number;
  fileName: string;
  fileIndex: number;
}

export interface DiffCommitFileCommandArg {
  commitHash: string;
  shortHash?: string;
  item: SnapshotDiffItem;
}

export interface RestoreFileCommandArg {
  commitHash: string;
  shortHash?: string;
  relPath: string;
}

export interface RestoreCommitCommandArg {
  commitHash: string;
  shortHash?: string;
  message?: string;
}

export interface ViewSubmissionCommandArg {
  submission: StepikBasedSubmission;
  fileName?: string;
}

export interface PullSubmissionCommandArg {
  submission?: StepikBasedSubmission;
  submissionId?: number;
  stageIndex?: number;
  solvedOnly?: boolean;
}

export interface SwitchStageCommandArg {
  stageIndex: number;
  title?: string;
}

export interface TaskPanelData {
  project: LoadedProject;
  stage: LoadedStage;
  latestActiveStage?: number;
  taskHtml: string;
  topics: Array<{ title: string; theory_id: number | null }>;
  submissions: StepikBasedSubmission[];
  isAuthenticated: boolean;
  historyCommits: HistoryCommitNode[];
  historyHasMore: boolean;
  selectedCommitDiff: SnapshotDiffResult | null;
}
