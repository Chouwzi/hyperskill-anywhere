import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import type {
  CourseInfoYaml,
  CourseRemoteInfoYaml,
  CourseRemoteTopicYaml,
  LessonInfoYaml,
  TaskFileYaml,
  TaskInfoYaml,
  TaskRemoteInfoYaml,
} from './types';

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;
const MONTHS = [
  'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
  'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec',
] as const;

/**
 * Formats a Date into JetBrains YamlMapper's exact UTC format:
 * "EEE, dd MMM yyyy HH:mm:ss zzz" (e.g. "Sun, 13 Dec 2026 12:18:30 UTC").
 */
export function formatHyperskillDate(date: Date = new Date()): string {
  const day = DAYS[date.getUTCDay()];
  const dd = String(date.getUTCDate()).padStart(2, '0');
  const mon = MONTHS[date.getUTCMonth()];
  const yyyy = date.getUTCFullYear();
  const hh = String(date.getUTCHours()).padStart(2, '0');
  const mm = String(date.getUTCMinutes()).padStart(2, '0');
  const ss = String(date.getUTCSeconds()).padStart(2, '0');
  return `${day}, ${dd} ${mon} ${yyyy} ${hh}:${mm}:${ss} UTC`;
}

/**
 * Sanitizes a Hyperskill project/stage title into a safe directory name matching JetBrains GeneratorUtils.
 */
export function sanitizeDirectoryName(title: string): string {
  return title
    .replace(/[<>:"/\\|?*]/g, ' ')
    .replace(/[\x00-\x1f]/g, '')
    .trim()
    .replace(/\.+$/, '') || 'untitled';
}

function serializeYamlV5(obj: Record<string, unknown>): string {
  const text = stringifyYaml(obj, {
    indent: 2,
    lineWidth: 0,
    minContentWidth: 0,
    singleQuote: false,
    nullStr: 'null',
    defaultStringType: 'PLAIN',
    defaultKeyType: 'PLAIN',
  });
  return text.replace(/\r\n/g, '\n');
}

function preserveExtraKeys(
  source: Record<string, unknown>,
  knownKeys: Set<string>,
  target: Record<string, unknown>,
): void {
  for (const [k, v] of Object.entries(source)) {
    if (!knownKeys.has(k) && v !== undefined) {
      target[k] = v;
    }
  }
}

// --- course-info.yaml ---

const COURSE_INFO_KNOWN = new Set([
  'type',
  'title',
  'language',
  'summary',
  'programming_language',
  'programming_language_version',
  'environment',
  'solutions_hidden',
  'content',
  'feedback_link',
  'tags',
  'environment_settings',
  'additional_files',
  'custom_content_path',
  'disabled_features',
  'mode',
  'yaml_version',
]);

export function parseCourseInfoYaml(rawText: string): CourseInfoYaml {
  const raw = (parseYaml(rawText) ?? {}) as Record<string, unknown>;
  const result: CourseInfoYaml = {
    ...raw,
    type: String(raw.type ?? 'hyperskill'),
    title: String(raw.title ?? ''),
    language: String(raw.language ?? 'English'),
    summary: raw.summary != null ? String(raw.summary) : '',
    programming_language: String(raw.programming_language ?? ''),
    programming_language_version:
      raw.programming_language_version != null && raw.programming_language_version !== ''
        ? String(raw.programming_language_version)
        : undefined,
    environment:
      raw.environment != null && raw.environment !== '' ? String(raw.environment) : undefined,
    solutions_hidden: raw.solutions_hidden === true ? true : undefined,
    content: Array.isArray(raw.content) ? raw.content.map(String) : undefined,
    feedback_link: raw.feedback_link != null ? String(raw.feedback_link) : undefined,
    tags: Array.isArray(raw.tags) ? raw.tags.map(String) : undefined,
    environment_settings:
      raw.environment_settings && typeof raw.environment_settings === 'object'
        ? (raw.environment_settings as Record<string, string>)
        : undefined,
    additional_files: Array.isArray(raw.additional_files)
      ? raw.additional_files.map((item) => {
          const rec = item as Record<string, unknown>;
          return {
            name: String(rec.name ?? ''),
            ...(rec.visible === true ? { visible: true } : {}),
            ...(rec.is_binary === true ? { is_binary: true } : {}),
          };
        })
      : [],
    custom_content_path:
      raw.custom_content_path != null && raw.custom_content_path !== ''
        ? String(raw.custom_content_path)
        : undefined,
    disabled_features: Array.isArray(raw.disabled_features)
      ? raw.disabled_features.map(String)
      : undefined,
    mode: raw.mode != null ? String(raw.mode) : undefined,
    yaml_version: typeof raw.yaml_version === 'number' ? raw.yaml_version : 5,
  };
  return result;
}

export function formatCourseInfoYaml(info: CourseInfoYaml): string {
  const out: Record<string, unknown> = {};
  out.type = info.type;
  out.title = info.title;
  out.language = info.language;
  if (info.summary) out.summary = info.summary;
  out.programming_language = info.programming_language;
  if (info.programming_language_version) {
    out.programming_language_version = info.programming_language_version;
  }
  if (info.environment) out.environment = info.environment;
  if (info.solutions_hidden === true) out.solutions_hidden = true;
  if (info.content && info.content.length > 0) out.content = info.content;
  if (info.feedback_link) out.feedback_link = info.feedback_link;
  if (info.tags && info.tags.length > 0) out.tags = info.tags;
  if (info.environment_settings && Object.keys(info.environment_settings).length > 0) {
    out.environment_settings = info.environment_settings;
  }
  out.additional_files = (info.additional_files ?? []).map((f) => {
    const rec: Record<string, unknown> = { name: f.name };
    if (f.visible === true) rec.visible = true;
    if (f.is_binary === true) rec.is_binary = true;
    return rec;
  });
  if (info.custom_content_path) out.custom_content_path = info.custom_content_path;
  if (info.disabled_features && info.disabled_features.length > 0) {
    out.disabled_features = info.disabled_features;
  }
  if (info.mode) out.mode = info.mode;
  preserveExtraKeys(info, COURSE_INFO_KNOWN, out);
  out.yaml_version = 5;
  return serializeYamlV5(out);
}

// --- course-remote-info.yaml ---

const COURSE_REMOTE_KNOWN = new Set([
  'hyperskill_project',
  'update_date',
  'stages',
  'topics',
]);

export function parseCourseRemoteInfoYaml(rawText: string): CourseRemoteInfoYaml {
  const raw = (parseYaml(rawText) ?? {}) as Record<string, unknown>;
  const hp = (raw.hyperskill_project ?? {}) as Record<string, unknown>;
  const rawTopics = (raw.topics ?? {}) as Record<string | number, unknown>;
  const topics: Record<string, CourseRemoteTopicYaml[]> = {};

  for (const [k, v] of Object.entries(rawTopics)) {
    if (!Array.isArray(v)) continue;
    topics[String(k)] = v.map((item) => {
      const rec = item as Record<string, unknown>;
      return {
        title: String(rec.title ?? ''),
        theory_id: rec.theory_id != null ? Number(rec.theory_id) : null,
      };
    });
  }

  return {
    ...raw,
    hyperskill_project: {
      id: Number(hp.id ?? 0),
      ide_files: String(hp.ide_files ?? ''),
      is_template_based: Boolean(hp.is_template_based),
      use_ide: hp.use_ide !== false,
    },
    update_date: String(raw.update_date ?? ''),
    stages: Array.isArray(raw.stages)
      ? raw.stages.map((s) => {
          const rec = s as Record<string, unknown>;
          return {
            id: Number(rec.id ?? 0),
            step: Number(rec.step ?? 0),
            is_completed: Boolean(rec.is_completed),
          };
        })
      : [],
    topics,
  };
}

export function formatCourseRemoteInfoYaml(info: CourseRemoteInfoYaml): string {
  const out: Record<string, unknown> = {
    hyperskill_project: {
      id: info.hyperskill_project.id,
      ide_files: info.hyperskill_project.ide_files,
      is_template_based: info.hyperskill_project.is_template_based,
      use_ide: info.hyperskill_project.use_ide,
    },
    update_date: info.update_date || formatHyperskillDate(),
    stages: info.stages.map((s) => ({
      id: s.id,
      step: s.step,
      is_completed: Boolean(s.is_completed),
    })),
  };
  if (info.topics && Object.keys(info.topics).length > 0) {
    out.topics = info.topics;
  }
  preserveExtraKeys(info, COURSE_REMOTE_KNOWN, out);
  return serializeYamlV5(out);
}

// --- lesson-info.yaml ---

const LESSON_INFO_KNOWN = new Set([
  'type',
  'custom_name',
  'content',
  'is_template_based',
  'tags',
  'current_task',
]);

export function parseLessonInfoYaml(rawText: string): LessonInfoYaml {
  const raw = (parseYaml(rawText) ?? {}) as Record<string, unknown>;
  return {
    ...raw,
    type: raw.type != null ? String(raw.type) : undefined,
    custom_name: raw.custom_name != null ? String(raw.custom_name) : undefined,
    content: Array.isArray(raw.content) ? raw.content.map(String) : [],
    // Default is true when omitted on FrameworkLesson (TrueValueFilter)
    is_template_based: raw.is_template_based === false ? false : true,
    tags: Array.isArray(raw.tags) ? raw.tags.map(String) : undefined,
    current_task: typeof raw.current_task === 'number' ? raw.current_task : undefined,
  };
}

export function formatLessonInfoYaml(info: LessonInfoYaml): string {
  const out: Record<string, unknown> = {};
  if (info.type) out.type = info.type;
  if (info.custom_name) out.custom_name = info.custom_name;
  out.content = info.content ?? [];
  // TrueValueFilter: only emit is_template_based when explicitly false
  if (info.is_template_based === false) {
    out.is_template_based = false;
  }
  if (info.tags && info.tags.length > 0) out.tags = info.tags;
  preserveExtraKeys(info, LESSON_INFO_KNOWN, out);
  return serializeYamlV5(out);
}

// --- task-info.yaml ---

const TASK_INFO_KNOWN = new Set([
  'type',
  'custom_name',
  'files',
  'feedback_link',
  'check_profile',
  'submission_language',
  'post_submission_on_open',
  'status',
  'feedback',
  'record',
  'tags',
]);

export function parseTaskInfoYaml(rawText: string): TaskInfoYaml {
  const raw = (parseYaml(rawText) ?? {}) as Record<string, unknown>;
  const files: TaskFileYaml[] = Array.isArray(raw.files)
    ? raw.files.map((item) => {
        const rec = item as Record<string, unknown>;
        const tf: TaskFileYaml = {
          name: String(rec.name ?? ''),
          visible: rec.visible !== false,
          learner_created: Boolean(rec.learner_created),
        };
        if (rec.editable === false) tf.editable = false;
        if (rec.propagatable === false) tf.propagatable = false;
        if (rec.highlight_level && rec.highlight_level !== 'ALL_PROBLEMS') {
          tf.highlight_level = String(rec.highlight_level) as TaskFileYaml['highlight_level'];
        }
        if (typeof rec.text === 'string') tf.text = rec.text;
        if (rec.is_binary === true) tf.is_binary = true;
        return tf;
      })
    : [];

  let feedback: TaskInfoYaml['feedback'];
  if (raw.feedback && typeof raw.feedback === 'object') {
    const fb = raw.feedback as Record<string, unknown>;
    feedback = {
      message: fb.message != null ? String(fb.message) : '',
      ...(fb.time != null ? { time: String(fb.time) } : {}),
      ...(fb.expected != null ? { expected: String(fb.expected) } : {}),
      ...(fb.actual != null ? { actual: String(fb.actual) } : {}),
    };
  }

  const rawStatus = String(raw.status ?? 'Unchecked');
  const status: TaskInfoYaml['status'] =
    rawStatus === 'Solved' || rawStatus === 'Failed' ? rawStatus : 'Unchecked';

  return {
    ...raw,
    type: String(raw.type ?? 'edu'),
    custom_name: raw.custom_name != null ? String(raw.custom_name) : undefined,
    files,
    feedback_link: raw.feedback_link != null ? String(raw.feedback_link) : undefined,
    check_profile: raw.check_profile != null ? String(raw.check_profile) : undefined,
    submission_language:
      raw.submission_language != null ? String(raw.submission_language) : undefined,
    post_submission_on_open:
      typeof raw.post_submission_on_open === 'boolean' ? raw.post_submission_on_open : undefined,
    status,
    feedback,
    record: typeof raw.record === 'number' ? raw.record : -1,
    tags: Array.isArray(raw.tags) ? raw.tags.map(String) : undefined,
  };
}

export function formatTaskInfoYaml(info: TaskInfoYaml): string {
  const out: Record<string, unknown> = {};
  out.type = info.type;
  if (info.custom_name) out.custom_name = info.custom_name;
  out.files = (info.files ?? []).map((f) => {
    const rec: Record<string, unknown> = {
      name: f.name,
      visible: Boolean(f.visible),
    };
    if (f.editable === false) rec.editable = false;
    if (f.propagatable === false) rec.propagatable = false;
    if (f.highlight_level && f.highlight_level !== 'ALL_PROBLEMS') {
      rec.highlight_level = f.highlight_level;
    }
    if (typeof f.text === 'string') rec.text = f.text;
    if (f.is_binary === true) rec.is_binary = true;
    rec.learner_created = Boolean(f.learner_created);
    return rec;
  });
  if (info.feedback_link) out.feedback_link = info.feedback_link;
  if (info.check_profile) out.check_profile = info.check_profile;
  if (info.submission_language) out.submission_language = info.submission_language;
  out.status = info.status;
  if (info.feedback) {
    const fb: Record<string, unknown> = { message: info.feedback.message ?? '' };
    if (info.feedback.time) fb.time = info.feedback.time;
    if (info.feedback.expected !== undefined) fb.expected = info.feedback.expected;
    if (info.feedback.actual !== undefined) fb.actual = info.feedback.actual;
    out.feedback = fb;
  }
  out.record = typeof info.record === 'number' ? info.record : -1;
  if (info.tags && info.tags.length > 0) out.tags = info.tags;
  if (info.post_submission_on_open === false) {
    out.post_submission_on_open = false;
  }
  preserveExtraKeys(info, TASK_INFO_KNOWN, out);
  return serializeYamlV5(out);
}

// --- task-remote-info.yaml ---

const TASK_REMOTE_KNOWN = new Set(['id', 'update_date']);

export function parseTaskRemoteInfoYaml(rawText: string): TaskRemoteInfoYaml {
  const raw = (parseYaml(rawText) ?? {}) as Record<string, unknown>;
  return {
    ...raw,
    id: Number(raw.id ?? 0),
    update_date: raw.update_date != null ? String(raw.update_date) : undefined,
  };
}

export function formatTaskRemoteInfoYaml(info: TaskRemoteInfoYaml): string {
  const out: Record<string, unknown> = { id: info.id };
  if (info.update_date) out.update_date = info.update_date;
  preserveExtraKeys(info, TASK_REMOTE_KNOWN, out);
  return serializeYamlV5(out);
}

// --- File IO helpers ---

export async function readCourseInfoFile(projectRoot: string): Promise<CourseInfoYaml> {
  const raw = await fs.readFile(path.join(projectRoot, 'course-info.yaml'), 'utf8');
  return parseCourseInfoYaml(raw);
}

export async function writeCourseInfoFile(projectRoot: string, info: CourseInfoYaml): Promise<void> {
  await fs.writeFile(path.join(projectRoot, 'course-info.yaml'), formatCourseInfoYaml(info), 'utf8');
}

export async function readCourseRemoteInfoFile(
  projectRoot: string,
): Promise<CourseRemoteInfoYaml | null> {
  try {
    const raw = await fs.readFile(path.join(projectRoot, 'course-remote-info.yaml'), 'utf8');
    return parseCourseRemoteInfoYaml(raw);
  } catch {
    return null;
  }
}

export async function writeCourseRemoteInfoFile(
  projectRoot: string,
  info: CourseRemoteInfoYaml,
): Promise<void> {
  await fs.writeFile(
    path.join(projectRoot, 'course-remote-info.yaml'),
    formatCourseRemoteInfoYaml(info),
    'utf8',
  );
}

export async function readLessonInfoFile(lessonDirPath: string): Promise<LessonInfoYaml> {
  const raw = await fs.readFile(path.join(lessonDirPath, 'lesson-info.yaml'), 'utf8');
  return parseLessonInfoYaml(raw);
}

export async function writeLessonInfoFile(
  lessonDirPath: string,
  info: LessonInfoYaml,
): Promise<void> {
  await fs.writeFile(path.join(lessonDirPath, 'lesson-info.yaml'), formatLessonInfoYaml(info), 'utf8');
}

export async function readTaskInfoFile(stageDirPath: string): Promise<TaskInfoYaml> {
  const raw = await fs.readFile(path.join(stageDirPath, 'task-info.yaml'), 'utf8');
  return parseTaskInfoYaml(raw);
}

export async function writeTaskInfoFile(stageDirPath: string, info: TaskInfoYaml): Promise<void> {
  await fs.writeFile(path.join(stageDirPath, 'task-info.yaml'), formatTaskInfoYaml(info), 'utf8');
}

export async function readTaskRemoteInfoFile(stageDirPath: string): Promise<TaskRemoteInfoYaml> {
  try {
    const raw = await fs.readFile(path.join(stageDirPath, 'task-remote-info.yaml'), 'utf8');
    return parseTaskRemoteInfoYaml(raw);
  } catch {
    return { id: 0 };
  }
}

export async function writeTaskRemoteInfoFile(
  stageDirPath: string,
  info: TaskRemoteInfoYaml,
): Promise<void> {
  await fs.writeFile(
    path.join(stageDirPath, 'task-remote-info.yaml'),
    formatTaskRemoteInfoYaml(info),
    'utf8',
  );
}
