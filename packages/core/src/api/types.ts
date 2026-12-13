export interface PageMeta {
  page: number;
  has_next: boolean;
  has_previous: boolean;
}

export interface HyperskillUserInfo {
  id: number;
  email: string;
  fullname: string;
  username?: string;
  is_guest: boolean;
  project: number | null;
  track_id?: number | null;
  track_title?: string | null;
  selected_tracks?: number[];
}

export interface HyperskillProject {
  id: number;
  title: string;
  description: string;
  ide_files: string;
  use_ide: boolean;
  language: string;
  environment: string | null;
  is_template_based: boolean;
}

export interface HyperskillStage {
  id: number;
  title: string;
  step: number;
  is_completed: boolean;
}

export interface HyperskillTopic {
  id: number;
  title: string;
  theory: number | null;
}

export interface HyperskillLearningActivity {
  type: 10 | 20 | number;
  target_id: number;
  topic_id: number | null;
}

export interface RawEduFile {
  name: string;
  is_visible: boolean;
  text: string;
  is_editable?: boolean;
  is_propagatable?: boolean;
  is_binary?: boolean;
}

export interface CourseAdditionalInfo {
  additional_files: RawEduFile[];
  solutions_hidden?: boolean;
}

export interface PyCharmStepOptions {
  task_type?: 'edu' | 'output' | 'ide' | 'theory' | string;
  lesson_type?: 'framework' | string;
  title?: string;
  description_text?: string;
  description_format?: 'HTML' | 'MD' | string;
  files?: RawEduFile[];
  hyperskill?: {
    files?: RawEduFile[];
  };
  samples?: [string, string][];
  execution_memory_limit?: number;
  execution_time_limit?: number;
  limits?: Record<string, { time: number; memory: number }>;
  code_templates?: Record<string, string>;
  code_templates_header_lines_count?: Record<string, number>;
  code_templates_footer_lines_count?: Record<string, number>;
  format_version?: number;
  custom_name?: string;
  solution_hidden?: boolean;
}

export interface StepBlock {
  name: string;
  text: string;
  video: unknown | null;
  feedback_correct: string | null;
  feedback_wrong: string | null;
  options: PyCharmStepOptions & Record<string, unknown>;
}

export interface HyperskillStepSource {
  id: number;
  position: number;
  lesson: number;
  progress: string | null;
  cost: number;
  updated_at: string;
  title: string;
  check_profile: string | null;
  is_next: boolean;
  is_completed: boolean;
  is_recommended: boolean;
  is_remote_tested: boolean;
  framework: string | null;
  topic: number | null;
  topic_theory: number | null;
  block: StepBlock;
}

export interface Attempt {
  id: number;
  time: string;
  time_left: number | null;
  step: number;
  dataset: Record<string, unknown> | string | null;
  status: 'active' | 'outdated' | string;
  user: number;
}

export interface SolutionFilePayload {
  name: string;
  text: string;
  is_visible: boolean;
}

export interface EduTaskReplyPayload {
  score: string; // "1" | "0" for EduTask, "" for RemoteEduTask
  solution: SolutionFilePayload[];
  check_profile?: string;
  feedback: { message: string } | null;
  version: 21;
}

export interface CodeTaskReplyPayload {
  code: string;
  language: string;
  version: 21;
}

/**
 * QuizReply MUST OMIT `version` (QuizReply @JsonIgnoreProperties({"version"})).
 */
export type QuizReplyPayload =
  | { choices: boolean[] }
  | { ordering: number[] }
  | { lines: Array<{ line_number: number; level: number }> }
  | { choices: Array<{ name_row: string; columns: Array<{ name: string; answer: boolean }> }> }
  | { number: string }
  | { text: string; files: [] }
  | { formula: string; files: [] }
  | { blanks: string[] }
  | { prompt: string }
  | { solve_sql: string }
  | { file: string }
  | { html: string; css: string; score: number };

export type SubmissionReplyPayload =
  | EduTaskReplyPayload
  | CodeTaskReplyPayload
  | QuizReplyPayload
  | Record<string, unknown>;

export interface SubmissionCreateRequest {
  attempt: number;
  reply: SubmissionReplyPayload;
}

export interface StepikBasedSubmission {
  id: number;
  attempt: number;
  step?: number;
  status: 'evaluation' | 'correct' | 'wrong' | 'rejected' | string | null;
  hint?: string | null;
  feedback?: { message?: string | null } | string | null;
  time?: string;
  reply?: Record<string, unknown>;
}

export interface WebSocketTokenResponse {
  token: string;
  url: string;
}

export interface HyperskillPublicUser {
  id: number;
  fullname: string;
}

export interface HyperskillLanguageSpec {
  id: string;
  displayName: string;
  requestLanguage: string;
  submissionLanguage: string;
  defaultVersion: string | null;
  testDirs: string[];
}

export const HYPERSKILL_LANGUAGES: Record<string, HyperskillLanguageSpec> = {
  java: {
    id: 'JAVA',
    displayName: 'Java',
    requestLanguage: 'java',
    submissionLanguage: 'java',
    defaultVersion: '11',
    testDirs: ['test', 'test/stageTest'],
  },
  kotlin: {
    id: 'kotlin',
    displayName: 'Kotlin',
    requestLanguage: 'kotlin',
    submissionLanguage: 'kotlin',
    defaultVersion: null,
    testDirs: ['test'],
  },
  scala: {
    id: 'Scala',
    displayName: 'Scala',
    requestLanguage: 'scala',
    submissionLanguage: 'scala',
    defaultVersion: null,
    testDirs: ['test'],
  },
  scala3: {
    id: 'Scala',
    displayName: 'Scala',
    requestLanguage: 'scala3',
    submissionLanguage: 'scala3',
    defaultVersion: null,
    testDirs: ['test'],
  },
  python: {
    id: 'Python',
    displayName: 'Python',
    requestLanguage: 'python',
    submissionLanguage: 'python',
    defaultVersion: '3.10',
    testDirs: ['hstest', 'test'],
  },
  javascript: {
    id: 'JavaScript',
    displayName: 'JavaScript',
    requestLanguage: 'javascript',
    submissionLanguage: 'javascript',
    defaultVersion: null,
    testDirs: ['hstest', 'test'],
  },
  go: {
    id: 'go',
    displayName: 'Go',
    requestLanguage: 'go',
    submissionLanguage: 'go',
    defaultVersion: null,
    testDirs: ['test'],
  },
  rust: {
    id: 'Rust',
    displayName: 'Rust',
    requestLanguage: 'rust',
    submissionLanguage: 'rust',
    defaultVersion: null,
    testDirs: ['tests', 'test'],
  },
  shell: {
    id: 'Shell Script',
    displayName: 'Shell Script',
    requestLanguage: 'shell',
    submissionLanguage: 'shell',
    defaultVersion: null,
    testDirs: ['test'],
  },
  cpp: {
    id: 'ObjectiveC',
    displayName: 'C++',
    requestLanguage: 'cpp',
    submissionLanguage: 'cpp',
    defaultVersion: null,
    testDirs: ['test'],
  },
  unity: {
    id: 'C#',
    displayName: 'C#',
    requestLanguage: 'unity',
    submissionLanguage: 'unity',
    defaultVersion: null,
    testDirs: ['test'],
  },
  csharp: {
    id: 'C#',
    displayName: 'C#',
    requestLanguage: 'unity',
    submissionLanguage: 'unity',
    defaultVersion: null,
    testDirs: ['test'],
  },
  php: {
    id: 'PHP',
    displayName: 'PHP',
    requestLanguage: 'php',
    submissionLanguage: 'php',
    defaultVersion: null,
    testDirs: ['test', 'tests'],
  },
  plaintext: {
    id: 'TEXT',
    displayName: 'Plain text',
    requestLanguage: 'TEXT',
    submissionLanguage: 'TEXT',
    defaultVersion: null,
    testDirs: ['test'],
  },
};

export function resolveLanguageSpec(language: string): HyperskillLanguageSpec {
  const key = language.trim().toLowerCase();
  if (HYPERSKILL_LANGUAGES[key]) return HYPERSKILL_LANGUAGES[key];
  if (key === 'c++' || key === 'objectivec') return HYPERSKILL_LANGUAGES.cpp;
  if (key === 'c#' || key === 'cs') return HYPERSKILL_LANGUAGES.csharp;
  if (key === 'shell script' || key === 'bash' || key === 'sh') return HYPERSKILL_LANGUAGES.shell;
  if (key === 'js' || key === 'typescript' || key === 'ts') return HYPERSKILL_LANGUAGES.javascript;
  if (key === 'py' || key === 'python3') return HYPERSKILL_LANGUAGES.python;
  if (key === 'golang') return HYPERSKILL_LANGUAGES.go;
  return {
    id: language,
    displayName: language,
    requestLanguage: key,
    submissionLanguage: key,
    defaultVersion: null,
    testDirs: ['test'],
  };
}

/**
 * Selects the highest version key from `step.block.options.code_templates` matching the course language.
 * Mirrors HyperskillLanguages code template version selection (SPEC_API_AND_RUNNERS Section 3.4).
 */
export function selectCodeSubmissionLanguage(
  courseLanguage: string,
  codeTemplates?: Record<string, string>,
): string {
  const spec = resolveLanguageSpec(courseLanguage);
  if (!codeTemplates || Object.keys(codeTemplates).length === 0) {
    return spec.submissionLanguage;
  }

  const base = spec.submissionLanguage.toLowerCase();
  const re = /^([a-zA-Z+#]+)\s?([.|0-9]+)?$/;
  let bestKey: string | null = null;
  let bestVer: number[] = [];

  for (const key of Object.keys(codeTemplates)) {
    const m = key.match(re);
    if (!m) continue;
    const langPart = m[1].toLowerCase();
    if (langPart !== base && !langPart.startsWith(base)) continue;
    const verParts = (m[2] ?? '0')
      .split('.')
      .map((s) => Number.parseInt(s, 10) || 0);
    if (!bestKey || compareVersionArrays(verParts, bestVer) > 0) {
      bestKey = key;
      bestVer = verParts;
    }
  }

  return bestKey ?? spec.submissionLanguage;
}

function compareVersionArrays(a: number[], b: number[]): number {
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i++) {
    const av = a[i] ?? 0;
    const bv = b[i] ?? 0;
    if (av !== bv) return av - bv;
  }
  return 0;
}

export function isAttemptActiveAndRunning(attempt: Attempt, nowMs = Date.now()): boolean {
  if (attempt.status !== 'active') return false;
  if (attempt.time_left === null) return true;
  const startMs = Date.parse(attempt.time);
  if (Number.isNaN(startMs)) return true;
  return startMs + attempt.time_left * 1000 > nowMs;
}
