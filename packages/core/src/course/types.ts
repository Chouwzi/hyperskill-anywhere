import type { HyperskillLanguageSpec } from '../api/types';
import type { AuthorContentsStorage, FileBasedStorageV3 } from '../storage';

export type TaskType =
  | 'edu'
  | 'remote_edu'
  | 'output'
  | 'theory'
  | 'ide'
  | 'code'
  | 'unsupported'
  | string;

export type CheckStatus = 'Unchecked' | 'Solved' | 'Failed';
export type ErrorHighlightLevel = 'ALL_PROBLEMS' | 'NONE' | 'TEMPORARY_SUPPRESSION';

export interface AdditionalFileYaml {
  name: string;
  visible?: boolean;
  is_binary?: boolean;
}

export interface CourseInfoYaml {
  type: 'hyperskill' | string;
  title: string;
  language: string;
  summary: string;
  programming_language: string;
  programming_language_version?: string;
  environment?: string;
  solutions_hidden?: boolean;
  content?: string[];
  feedback_link?: string;
  tags?: string[];
  environment_settings?: Record<string, string>;
  additional_files: AdditionalFileYaml[];
  custom_content_path?: string;
  disabled_features?: string[];
  mode?: 'Study' | 'Course Creator' | string;
  yaml_version: number;
  [extraKey: string]: unknown;
}

export interface CourseRemoteStageYaml {
  id: number;
  step: number;
  is_completed: boolean;
}

export interface CourseRemoteTopicYaml {
  title: string;
  theory_id: number | null;
}

export interface CourseRemoteInfoYaml {
  hyperskill_project: {
    id: number;
    ide_files: string;
    is_template_based: boolean;
    use_ide: boolean;
  };
  update_date: string;
  stages: CourseRemoteStageYaml[];
  topics: Record<string, CourseRemoteTopicYaml[]>;
  [extraKey: string]: unknown;
}

export interface LessonInfoYaml {
  type?: 'framework' | string;
  custom_name?: string;
  content: string[];
  is_template_based?: boolean;
  tags?: string[];
  current_task?: number;
  [extraKey: string]: unknown;
}

export interface TaskFileYaml {
  name: string;
  visible: boolean;
  editable?: boolean;
  propagatable?: boolean;
  highlight_level?: ErrorHighlightLevel;
  text?: string;
  is_binary?: boolean;
  learner_created: boolean;
}

export interface CheckFeedbackYaml {
  message: string;
  time?: string;
  expected?: string;
  actual?: string;
}

export interface TaskInfoYaml {
  type: TaskType;
  custom_name?: string;
  files: TaskFileYaml[];
  feedback_link?: string;
  check_profile?: string;
  submission_language?: string;
  post_submission_on_open?: boolean;
  status: CheckStatus;
  feedback?: CheckFeedbackYaml;
  record?: number;
  tags?: string[];
  [extraKey: string]: unknown;
}

export interface TaskRemoteInfoYaml {
  id: number;
  update_date?: string;
  [extraKey: string]: unknown;
}

export interface LoadedStage {
  /** 1-based stage index */
  index: number;
  /** Directory name inside the lesson directory */
  dirName: string;
  /** Absolute path to the stage metadata directory */
  dirPath: string;
  /** HyperskillStage.id (from course-remote-info.yaml) */
  id: number;
  /** Hyperskill step ID */
  stepId: number;
  /** Display title */
  title: string;
  /** Completed state (from remote info or Solved status) */
  completed: boolean;
  /** Parsed task-info.yaml */
  taskInfo: TaskInfoYaml;
  /** Parsed task-remote-info.yaml */
  taskRemoteInfo: TaskRemoteInfoYaml;
  /** storage_v3 ref name, e.g. "stage_2286" or "step_35309" */
  storageRef: string;
}

export interface LoadedProject {
  projectRoot: string;
  courseInfo: CourseInfoYaml;
  courseRemoteInfo: CourseRemoteInfoYaml | null;
  lessonDirName: string;
  lessonDirPath: string;
  lessonInfo: LessonInfoYaml;
  /** Active stage working directory (`<lessonDirPath>/task` for framework lessons) */
  taskDirPath: string;
  stages: LoadedStage[];
  /** 1-based active stage index */
  currentStageIndex: number;
  storage: FileBasedStorageV3;
  authorDb: AuthorContentsStorage;
  languageSpec: HyperskillLanguageSpec;
  propagateFilesOnNavigation: boolean;
}

export type ConflictStrategy = 'keep' | 'replace' | 'merge';

export interface StageConflictFile {
  path: string;
  currentContent: string | null;
  targetContent: string | null;
  unifiedDiff: string;
}

export interface StageSwitchResult {
  fromStage: number;
  toStage: number;
  title: string;
  filesUpdated: string[];
  filesPreserved: string[];
  conflicts: StageConflictFile[];
}
