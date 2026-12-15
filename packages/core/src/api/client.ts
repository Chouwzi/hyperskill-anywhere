import {
  AuthManager,
  HYPERSKILL_BASE_URL,
  HYPERSKILL_PORT_MIN,
  HyperskillAuthError,
  type FetchLike,
} from '../auth';
import type {
  Attempt,
  CourseAdditionalInfo,
  HyperskillLearningActivity,
  HyperskillProject,
  HyperskillPublicUser,
  HyperskillStage,
  HyperskillStepSource,
  HyperskillTopic,
  HyperskillUserInfo,
  PageMeta,
  StepikBasedSubmission,
  SubmissionCreateRequest,
  WebSocketTokenResponse,
} from './types';

export const DEFAULT_USER_AGENT = `Hyperskill Academy/version(2026.23-2026.2)/${process.platform}/CLI`;
export const DEFAULT_TIMEOUT_MS = 60_000;
export const DEFAULT_PAGE_SIZE = 100;

export class HyperskillApiError extends Error {
  readonly status: number;
  readonly body: string;
  readonly url: string;

  constructor(status: number, message: string, url: string, body = '') {
    super(message);
    this.name = 'HyperskillApiError';
    this.status = status;
    this.url = url;
    this.body = body;
  }
}

export interface HyperskillApiClientOptions {
  auth?: AuthManager;
  baseUrl?: string;
  ideRpcPort?: number;
  userAgent?: string;
  timeoutMs?: number;
  fetchImpl?: FetchLike;
}

/**
 * Extracts a numeric Hyperskill project ID from either a raw number/string ("383")
 * or a Hyperskill web URL ("https://hyperskill.org/projects/383/stages/2281/implement").
 */
export function parseProjectIdOrUrl(input: string | number): {
  projectId: number;
  stageId?: number;
} {
  if (typeof input === 'number' && Number.isInteger(input) && input > 0) {
    return { projectId: input };
  }
  const str = String(input).trim();
  if (/^\d+$/.test(str)) {
    return { projectId: Number.parseInt(str, 10) };
  }
  const projectMatch = str.match(/\/projects\/(\d+)/i);
  if (!projectMatch) {
    throw new Error(`Invalid Hyperskill project ID or URL: "${input}"`);
  }
  const stageMatch = str.match(/\/stages\/(\d+)/i);
  return {
    projectId: Number.parseInt(projectMatch[1], 10),
    stageId: stageMatch ? Number.parseInt(stageMatch[1], 10) : undefined,
  };
}

export class HyperskillApiClient {
  readonly auth: AuthManager;
  readonly baseUrl: string;
  readonly ideRpcPort: number;
  readonly userAgent: string;
  readonly timeoutMs: number;
  private readonly fetchImpl: FetchLike;

  constructor(options: HyperskillApiClientOptions = {}) {
    this.baseUrl = (options.baseUrl ?? HYPERSKILL_BASE_URL).replace(/\/+$/, '');
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.auth =
      options.auth ??
      new AuthManager({
        baseUrl: this.baseUrl,
        fetchImpl: this.fetchImpl,
      });
    this.ideRpcPort = options.ideRpcPort ?? HYPERSKILL_PORT_MIN;
    this.userAgent = options.userAgent ?? DEFAULT_USER_AGENT;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  private buildUrl(pathnameOrUrl: string, query?: Record<string, string | number | undefined>): string {
    const url = /^https?:\/\//i.test(pathnameOrUrl)
      ? new URL(pathnameOrUrl)
      : new URL(pathnameOrUrl.startsWith('/') ? pathnameOrUrl : `/${pathnameOrUrl}`, this.baseUrl);
    if (query) {
      for (const [k, v] of Object.entries(query)) {
        if (v !== undefined) {
          url.searchParams.set(k, String(v));
        }
      }
    }
    if (!url.searchParams.has('ide_rpc_port') && this.ideRpcPort > 0) {
      url.searchParams.set('ide_rpc_port', String(this.ideRpcPort));
    }
    return url.toString();
  }

  private async requestRaw(
    method: string,
    pathnameOrUrl: string,
    options: {
      query?: Record<string, string | number | undefined>;
      body?: unknown;
      authenticated?: boolean;
      accept?: string;
    } = {},
  ): Promise<Response> {
    const authenticated = options.authenticated ?? true;
    const url = this.buildUrl(pathnameOrUrl, options.query);

    const execOnce = async (forceRefresh: boolean): Promise<Response> => {
      const headers: Record<string, string> = {
        'User-Agent': this.userAgent,
        Accept: options.accept ?? 'application/json',
      };
      if (authenticated) {
        const token = await this.auth.getValidAccessToken(forceRefresh);
        headers.Authorization = `Bearer ${token}`;
      }
      let serializedBody: string | undefined;
      if (options.body !== undefined) {
        headers['Content-Type'] = 'application/json; charset=utf-8';
        serializedBody = JSON.stringify(options.body);
      }

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);
      timer.unref();
      try {
        return await this.fetchImpl(url, {
          method,
          headers,
          body: serializedBody,
          signal: controller.signal,
        });
      } finally {
        clearTimeout(timer);
      }
    };

    let response = await execOnce(false);

    // Single reactive 401 retry matching StepikBasedConnector.withTokenRefreshIfFailed()
    if (response.status === 401 && authenticated) {
      try {
        response = await execOnce(true);
      } catch (err) {
        if (err instanceof HyperskillAuthError) throw err;
        throw new HyperskillApiError(401, 'Session expired (HTTP 401)', url);
      }
    }

    if (!response.ok) {
      const text = await response.text().catch(() => '');
      throw new HyperskillApiError(
        response.status,
        `Hyperskill API ${method} ${pathnameOrUrl} failed (HTTP ${response.status})`,
        url,
        text,
      );
    }
    return response;
  }

  private async requestJson<T>(
    method: string,
    pathnameOrUrl: string,
    options: {
      query?: Record<string, string | number | undefined>;
      body?: unknown;
      authenticated?: boolean;
    } = {},
  ): Promise<T> {
    const resp = await this.requestRaw(method, pathnameOrUrl, options);
    return (await resp.json()) as T;
  }

  private async paginateAll<T>(
    pathname: string,
    listKey: string,
    query: Record<string, string | number | undefined>,
    authenticated = true,
  ): Promise<T[]> {
    const collected: T[] = [];
    let page = 1;
    while (true) {
      const data = await this.requestJson<Record<string, unknown>>('GET', pathname, {
        query: { ...query, page, page_size: DEFAULT_PAGE_SIZE },
        authenticated,
      });
      const items = data[listKey];
      if (Array.isArray(items)) {
        collected.push(...(items as T[]));
      }
      const meta = data.meta as PageMeta | undefined;
      if (!meta?.has_next) break;
      page += 1;
      if (page > 100) break; // Safety cap
    }
    return collected;
  }

  // --- Endpoint #1: Current Profile ---
  async getCurrentProfile(): Promise<HyperskillUserInfo> {
    const data = await this.requestJson<{ profiles: HyperskillUserInfo[] }>('GET', '/api/profiles/current');
    const profile = data.profiles?.[0];
    if (!profile) {
      throw new HyperskillApiError(404, 'No current profile returned by Hyperskill', '/api/profiles/current');
    }
    return profile;
  }

  /** Alias for `getCurrentProfile()` returning the authenticated Hyperskill user. */
  async getCurrentUser(): Promise<HyperskillUserInfo> {
    return this.getCurrentProfile();
  }

  // --- Endpoint #2: Project Metadata ---
  async getProject(projectId: number): Promise<HyperskillProject> {
    const data = await this.requestJson<{ projects: HyperskillProject[] }>(
      'GET',
      `/api/projects/${projectId}`,
    );
    const project = data.projects?.[0];
    if (!project) {
      throw new HyperskillApiError(404, `Project ${projectId} not found`, `/api/projects/${projectId}`);
    }
    return project;
  }

  // --- Endpoint #3: Ordered Stages ---
  async getStages(projectId: number): Promise<HyperskillStage[]> {
    return this.paginateAll<HyperskillStage>('/api/stages', 'stages', { project: projectId });
  }

  // --- Endpoint #4: Topics for Stage ---
  async getTopicsForStage(stageId: number, filterWithTheory = true): Promise<HyperskillTopic[]> {
    const topics = await this.paginateAll<HyperskillTopic>('/api/topics', 'topics', {
      stage: stageId,
    });
    return filterWithTheory ? topics.filter((t) => t.theory !== null) : topics;
  }

  // --- Endpoints #5 & #6: Steps by IDs (supports anonymous fallback if requested) ---
  async getSteps(stepIds: number[], authenticated = true): Promise<HyperskillStepSource[]> {
    if (stepIds.length === 0) return [];
    const results: HyperskillStepSource[] = [];
    // Batch into groups of 50 to avoid overly long URLs
    for (let i = 0; i < stepIds.length; i += 50) {
      const batch = stepIds.slice(i, i + 50);
      const batchItems = await this.paginateAll<HyperskillStepSource>(
        '/api/steps',
        'steps',
        { ids: batch.join(',') },
        authenticated,
      );
      results.push(...batchItems);
    }
    return results;
  }

  async getStep(stepId: number, authenticated = true): Promise<HyperskillStepSource> {
    const steps = await this.getSteps([stepId], authenticated);
    const step = steps.find((s) => s.id === stepId) ?? steps[0];
    if (!step) {
      throw new HyperskillApiError(404, `Step ${stepId} not found`, `/api/steps?ids=${stepId}`);
    }
    return step;
  }

  // --- Endpoint #7: Steps by Topic ---
  async getStepsByTopic(topicId: number): Promise<HyperskillStepSource[]> {
    return this.paginateAll<HyperskillStepSource>('/api/steps', 'steps', { topic: topicId });
  }

  // --- Endpoint #8: Complete Theory Step ---
  async completeStep(stepId: number): Promise<void> {
    await this.requestRaw('POST', `/api/steps/${stepId}/complete`, { body: {} });
  }

  // --- Endpoint #9: Next Learning Activity ---
  async getNextLearningActivities(): Promise<HyperskillLearningActivity[]> {
    const data = await this.requestJson<{ 'learning-activities'?: HyperskillLearningActivity[] }>(
      'GET',
      '/api/learning-activities/next',
    );
    return data['learning-activities'] ?? [];
  }

  // --- Endpoint #10: Additional Project Files ---
  async getAdditionalFiles(projectId: number, ideFilesUrl?: string): Promise<CourseAdditionalInfo> {
    const target =
      ideFilesUrl && /^https?:\/\//i.test(ideFilesUrl)
        ? ideFilesUrl
        : `/api/projects/${projectId}/additional-files/additional_files.json`;
    return this.requestJson<CourseAdditionalInfo>('GET', target);
  }

  // --- Endpoint #11: Public User ---
  async getPublicUser(userId: number): Promise<HyperskillPublicUser | null> {
    const data = await this.requestJson<{ users?: HyperskillPublicUser[] }>(
      'GET',
      `/api/users/${userId}`,
    );
    return data.users?.[0] ?? null;
  }

  // --- Endpoint #12: List Attempts ---
  async getAttempts(stepId: number, userId: number): Promise<Attempt[]> {
    return this.paginateAll<Attempt>('/api/attempts', 'attempts', {
      step: stepId,
      user: userId,
    });
  }

  // --- Endpoint #13: Create Attempt ---
  async createAttempt(stepId: number): Promise<Attempt> {
    const data = await this.requestJson<{ attempts?: Attempt[] }>('POST', '/api/attempts', {
      body: { step: stepId },
    });
    const attempt = data.attempts?.[0];
    if (!attempt) {
      throw new HyperskillApiError(500, `Failed to create attempt for step ${stepId}`, '/api/attempts');
    }
    return attempt;
  }

  // --- Endpoint #14: Download Dataset ---
  async getAttemptDataset(attemptId: number): Promise<string> {
    const resp = await this.requestRaw('GET', `/api/attempts/${attemptId}/dataset`, {
      accept: 'text/plain',
    });
    return resp.text();
  }

  // --- Endpoint #15: List Submissions ---
  async getSubmissions(
    userId: number,
    stepIds: number | number[],
    limit?: number,
  ): Promise<StepikBasedSubmission[]> {
    const stepList = Array.isArray(stepIds)
      ? Array.from(new Set(stepIds.filter((id) => Number.isInteger(id) && id > 0)))
      : [stepIds].filter((id) => Number.isInteger(id) && id > 0);
    if (stepList.length === 0) return [];

    if (stepList.length <= 50) {
      const stepCsv = stepList.join(',');
      if (limit !== undefined && limit <= DEFAULT_PAGE_SIZE) {
        const data = await this.requestJson<{ submissions?: StepikBasedSubmission[] }>(
          'GET',
          '/api/submissions',
          { query: { user: userId, step: stepCsv, page: 1, page_size: limit } },
        );
        return (data.submissions ?? []).slice(0, limit);
      }
      const all = await this.paginateAll<StepikBasedSubmission>('/api/submissions', 'submissions', {
        user: userId,
        step: stepCsv,
      });
      return limit !== undefined ? all.slice(0, limit) : all;
    }

    const collected: StepikBasedSubmission[] = [];
    for (let i = 0; i < stepList.length; i += 50) {
      const batch = stepList.slice(i, i + 50);
      const batchItems = await this.paginateAll<StepikBasedSubmission>(
        '/api/submissions',
        'submissions',
        { user: userId, step: batch.join(',') },
      );
      collected.push(...batchItems);
      if (limit !== undefined && collected.length >= limit) {
        return collected.slice(0, limit);
      }
    }
    return limit !== undefined ? collected.slice(0, limit) : collected;
  }

  /** Fetches submissions across multiple step IDs for a given user. */
  async getSubmissionsForSteps(
    userId: number,
    stepIds: number[],
    limit?: number,
  ): Promise<StepikBasedSubmission[]> {
    return this.getSubmissions(userId, stepIds, limit);
  }

  // --- Endpoint #16: Poll Single Submission ---
  async getSubmission(submissionId: number): Promise<StepikBasedSubmission> {
    const data = await this.requestJson<{ submissions?: StepikBasedSubmission[] }>(
      'GET',
      `/api/submissions/${submissionId}`,
    );
    const sub = data.submissions?.[0];
    if (!sub) {
      throw new HyperskillApiError(
        404,
        `Submission ${submissionId} not found`,
        `/api/submissions/${submissionId}`,
      );
    }
    return sub;
  }

  // --- Endpoint #17: Post Submission ---
  async createSubmission(payload: SubmissionCreateRequest): Promise<StepikBasedSubmission> {
    const data = await this.requestJson<{ submissions?: StepikBasedSubmission[] }>(
      'POST',
      '/api/submissions',
      { body: payload },
    );
    const sub = data.submissions?.[0];
    if (!sub) {
      throw new HyperskillApiError(500, 'Hyperskill returned empty submissions array', '/api/submissions');
    }
    return sub;
  }

  // --- Endpoint #18: Centrifugo v2 WebSocket Token ---
  async getWebSocketToken(): Promise<WebSocketTokenResponse> {
    return this.requestJson<WebSocketTokenResponse>('POST', '/api/ws', { body: {} });
  }

  // --- Endpoints #19 & #20: Optional Telemetry ---
  async sendFrontendEvents(events: Array<Record<string, unknown>>): Promise<void> {
    await this.requestRaw('POST', '/api/frontend-events', { body: events });
  }

  async sendTimeSpentEvents(events: Array<{ step: number; duration: number }>): Promise<void> {
    await this.requestRaw('POST', '/api/time-spent-events', { body: events });
  }
}
