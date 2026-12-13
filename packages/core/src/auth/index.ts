import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as fsSync from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as http from 'node:http';
import { spawn } from 'node:child_process';

export const HYPERSKILL_BASE_URL = 'https://hyperskill.org';
export const HYPERSKILL_OAUTH_AUTHORIZE_URL = `${HYPERSKILL_BASE_URL}/oauth2/authorize/`;
export const HYPERSKILL_OAUTH_TOKEN_URL = `${HYPERSKILL_BASE_URL}/oauth2/token/`;
export const HYPERSKILL_CLIENT_ID = 'GKpYyTCgF2KRywYibxdPZ8wLSfVMAeJU38F1uG1Z';
export const HYPERSKILL_OAUTH_SCOPE = 'read write';
export const HYPERSKILL_REDIRECT_HOST = '127.0.0.1';
export const HYPERSKILL_REDIRECT_PATH = '/api/hyperskill/oauth';
export const HYPERSKILL_PORT_MIN = 63342;
export const HYPERSKILL_PORT_MAX = 63362;
export const TOKEN_REFRESH_BUFFER_SECONDS = 600;

export interface StoredUserSummary {
  id: number;
  fullname: string;
  username?: string;
  email?: string;
  trackId?: number | null;
  trackTitle?: string | null;
  projectId?: number | null;
}

export interface StoredCredentials {
  accessToken: string;
  refreshToken?: string;
  /** Absolute Unix epoch seconds */
  expiresAt: number;
  user?: StoredUserSummary;
}

export interface PendingOAuthState {
  state: string;
  codeVerifier: string;
  codeChallenge: string;
  redirectUri: string;
  authUrl: string;
  createdAt: number;
}

export interface PkcePair {
  state: string;
  codeVerifier: string;
  codeChallenge: string;
}

export class HyperskillAuthError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'HyperskillAuthError';
    this.code = code;
  }
}

export function isTermuxEnvironment(): boolean {
  return (
    Boolean(process.env.TERMUX_VERSION) ||
    Boolean(process.env.PREFIX && process.env.PREFIX.includes('com.termux')) ||
    fsSync.existsSync('/data/data/com.termux')
  );
}

export function getDefaultConfigDir(): string {
  if (process.env.HYPERSKILL_CONFIG_DIR) {
    return path.resolve(process.env.HYPERSKILL_CONFIG_DIR);
  }
  if (process.env.XDG_CONFIG_HOME) {
    return path.join(process.env.XDG_CONFIG_HOME, 'hyperskill-anywhere');
  }
  if (process.platform === 'win32' && process.env.APPDATA) {
    return path.join(process.env.APPDATA, 'hyperskill-anywhere');
  }
  return path.join(os.homedir(), '.config', 'hyperskill-anywhere');
}

export function base64UrlEncodeNoPad(buf: Uint8Array): string {
  return Buffer.from(buf)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

export function computeS256Challenge(codeVerifier: string): string {
  const digest = createHash('sha256').update(Buffer.from(codeVerifier, 'ascii')).digest();
  return base64UrlEncodeNoPad(digest);
}

export function generatePkcePair(): PkcePair {
  const state = base64UrlEncodeNoPad(randomBytes(32));
  const codeVerifier = base64UrlEncodeNoPad(randomBytes(32));
  const codeChallenge = computeS256Challenge(codeVerifier);
  return { state, codeVerifier, codeChallenge };
}

export function isValidRedirectPort(port: number): boolean {
  return Number.isInteger(port) && port >= HYPERSKILL_PORT_MIN && port <= HYPERSKILL_PORT_MAX;
}

export function buildRedirectUri(port: number = HYPERSKILL_PORT_MIN): string {
  if (!isValidRedirectPort(port)) {
    throw new HyperskillAuthError(
      'INVALID_PORT',
      `Hyperskill OAuth redirect port must be in ${HYPERSKILL_PORT_MIN}..${HYPERSKILL_PORT_MAX}, got ${port}`,
    );
  }
  return `http://${HYPERSKILL_REDIRECT_HOST}:${port}${HYPERSKILL_REDIRECT_PATH}`;
}

export function buildAuthorizeUrl(options: {
  redirectUri: string;
  state: string;
  codeChallenge: string;
  baseUrl?: string;
}): string {
  const base = (options.baseUrl ?? HYPERSKILL_BASE_URL).replace(/\/+$/, '');
  const url = new URL(`${base}/oauth2/authorize/`);
  url.searchParams.set('client_id', HYPERSKILL_CLIENT_ID);
  url.searchParams.set('grant_type', 'code');
  url.searchParams.set('redirect_uri', options.redirectUri);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('scope', HYPERSKILL_OAUTH_SCOPE);
  url.searchParams.set('utm_source', 'ide');
  url.searchParams.set('utm_medium', 'ide');
  url.searchParams.set('utm_campaign', 'ide');
  url.searchParams.set('utm_content', 'login');
  url.searchParams.set('state', options.state);
  url.searchParams.set('code_challenge', options.codeChallenge);
  url.searchParams.set('code_challenge_method', 'S256');
  return url.toString();
}

export function constantTimeEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

export interface CallbackValidationResult {
  valid: boolean;
  code?: string;
  state?: string;
  errorCode?: string;
  errorMessage?: string;
}

/**
 * Validates incoming loopback OAuth callback request strictly per SPEC_API_AND_RUNNERS Section 2.3:
 * 1. Rejects any non-empty HTTP Origin header (CSRF guard).
 * 2. Verifies path matches `/api/hyperskill/oauth`.
 * 3. Rejects OAuth error responses.
 * 4. Verifies `state` using constant-time comparison.
 */
export function validateOAuthCallbackRequest(params: {
  url: string;
  originHeader?: string | string[] | undefined;
  expectedState: string;
}): CallbackValidationResult {
  const rawOrigin = Array.isArray(params.originHeader)
    ? params.originHeader.join(',')
    : params.originHeader;
  if (rawOrigin !== undefined && rawOrigin.trim().length > 0) {
    return {
      valid: false,
      errorCode: 'FORBIDDEN_ORIGIN',
      errorMessage: 'Cross-origin OAuth callback rejected (Origin header must be absent)',
    };
  }

  let parsed: URL;
  try {
    parsed = new URL(params.url, `http://${HYPERSKILL_REDIRECT_HOST}:${HYPERSKILL_PORT_MIN}`);
  } catch {
    return {
      valid: false,
      errorCode: 'INVALID_CALLBACK_URL',
      errorMessage: 'Malformed OAuth callback URL',
    };
  }

  if (parsed.pathname !== HYPERSKILL_REDIRECT_PATH) {
    return {
      valid: false,
      errorCode: 'INVALID_PATH',
      errorMessage: `Unexpected callback path: ${parsed.pathname}`,
    };
  }

  const oauthError = parsed.searchParams.get('error');
  if (oauthError) {
    return {
      valid: false,
      errorCode: 'OAUTH_ERROR',
      errorMessage: `OAuth authorization denied: ${oauthError}`,
    };
  }

  const code = parsed.searchParams.get('code')?.trim() ?? '';
  const state = parsed.searchParams.get('state')?.trim() ?? '';
  if (!code) {
    return {
      valid: false,
      errorCode: 'MISSING_CODE',
      errorMessage: 'Missing authorization code in OAuth callback',
    };
  }
  if (!state || !constantTimeEquals(state, params.expectedState)) {
    return {
      valid: false,
      errorCode: 'STATE_MISMATCH',
      errorMessage: 'OAuth state mismatch — possible CSRF or stale login attempt',
    };
  }

  return { valid: true, code, state };
}

/**
 * Parses either a full pasted redirect URL (`http://127.0.0.1:63342/api/hyperskill/oauth?code=...&state=...`)
 * or a raw authorization code string for manual Termux/SSH login.
 */
export function parseCodeOrRedirectUrl(
  input: string,
  expectedState?: string,
): { code: string; state?: string } {
  const trimmed = input.trim();
  if (!trimmed) {
    throw new HyperskillAuthError('EMPTY_CODE', 'Authorization code or redirect URL is empty');
  }

  if (/^https?:\/\//i.test(trimmed) || trimmed.includes('code=')) {
    const urlStr = /^https?:\/\//i.test(trimmed)
      ? trimmed
      : `http://${HYPERSKILL_REDIRECT_HOST}:${HYPERSKILL_PORT_MIN}${HYPERSKILL_REDIRECT_PATH}?${trimmed.replace(/^\?/, '')}`;
    const parsed = new URL(urlStr);
    const err = parsed.searchParams.get('error');
    if (err) {
      throw new HyperskillAuthError('OAUTH_ERROR', `Authorization failed: ${err}`);
    }
    const code = parsed.searchParams.get('code')?.trim();
    const state = parsed.searchParams.get('state')?.trim() ?? undefined;
    if (!code) {
      throw new HyperskillAuthError('MISSING_CODE', 'Redirect URL does not contain a "code" parameter');
    }
    if (expectedState && state && !constantTimeEquals(state, expectedState)) {
      throw new HyperskillAuthError(
        'STATE_MISMATCH',
        'OAuth state mismatch in pasted redirect URL; please run login again',
      );
    }
    return { code, state };
  }

  return { code: trimmed };
}

async function writeSecureJsonFile(filePath: string, payload: unknown): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const text = `${JSON.stringify(payload, null, 2)}\n`;
  await fs.writeFile(filePath, text, { encoding: 'utf8', mode: 0o600 });
  if (process.platform !== 'win32') {
    await fs.chmod(filePath, 0o600).catch(() => undefined);
  }
}

export class CredentialStore {
  readonly configDir: string;
  readonly credentialsPath: string;
  readonly pendingAuthPath: string;

  constructor(configDir: string = getDefaultConfigDir()) {
    this.configDir = path.resolve(configDir);
    this.credentialsPath = path.join(this.configDir, 'credentials.json');
    this.pendingAuthPath = path.join(this.configDir, 'pending-auth.json');
  }

  async loadCredentials(): Promise<StoredCredentials | null> {
    if (process.env.HYPERSKILL_ACCESS_TOKEN) {
      return {
        accessToken: process.env.HYPERSKILL_ACCESS_TOKEN.trim(),
        refreshToken: process.env.HYPERSKILL_REFRESH_TOKEN?.trim() || undefined,
        expiresAt: Math.floor(Date.now() / 1000) + 3600,
      };
    }
    try {
      const raw = await fs.readFile(this.credentialsPath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<StoredCredentials>;
      if (!parsed.accessToken || typeof parsed.accessToken !== 'string') {
        return null;
      }
      return {
        accessToken: parsed.accessToken,
        refreshToken: typeof parsed.refreshToken === 'string' ? parsed.refreshToken : undefined,
        expiresAt: typeof parsed.expiresAt === 'number' ? parsed.expiresAt : 0,
        user: parsed.user,
      };
    } catch {
      return null;
    }
  }

  async saveCredentials(creds: StoredCredentials): Promise<void> {
    await writeSecureJsonFile(this.credentialsPath, creds);
  }

  async clearCredentials(): Promise<void> {
    await fs.unlink(this.credentialsPath).catch(() => undefined);
  }

  async savePendingAuth(pending: PendingOAuthState): Promise<void> {
    await writeSecureJsonFile(this.pendingAuthPath, pending);
  }

  async loadPendingAuth(maxAgeMs = 30 * 60 * 1000): Promise<PendingOAuthState | null> {
    try {
      const raw = await fs.readFile(this.pendingAuthPath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<PendingOAuthState>;
      if (!parsed.state || !parsed.codeVerifier || !parsed.redirectUri || !parsed.authUrl) {
        return null;
      }
      if (typeof parsed.createdAt === 'number' && Date.now() - parsed.createdAt > maxAgeMs) {
        return null;
      }
      return parsed as PendingOAuthState;
    } catch {
      return null;
    }
  }

  async clearPendingAuth(): Promise<void> {
    await fs.unlink(this.pendingAuthPath).catch(() => undefined);
  }
}

export function openUrlInBrowser(url: string): boolean {
  try {
    let cmd: string;
    let args: string[];
    if (isTermuxEnvironment()) {
      cmd = 'termux-open-url';
      args = [url];
    } else if (process.platform === 'darwin') {
      cmd = 'open';
      args = [url];
    } else if (process.platform === 'win32') {
      cmd = 'cmd';
      args = ['/c', 'start', '', url.replace(/&/g, '^&')];
    } else {
      cmd = 'xdg-open';
      args = [url];
    }
    const child = spawn(cmd, args, {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.on('error', () => {
      // Non-fatal; caller always displays URL for manual copy
    });
    child.unref();
    return true;
  } catch {
    return false;
  }
}

function tryTermuxWakeLock(enable: boolean): void {
  if (!isTermuxEnvironment()) return;
  try {
    const child = spawn(enable ? 'termux-wake-lock' : 'termux-wake-unlock', [], {
      stdio: 'ignore',
    });
    child.on('error', () => undefined);
  } catch {
    // Optional utility
  }
}

export interface LoopbackServerHandle {
  port: number;
  redirectUri: string;
  waitForCode: Promise<{ code: string; state: string }>;
  close(): Promise<void>;
}

/**
 * Binds an HTTP loopback server on 127.0.0.1 probing strictly ports 63342..63362.
 */
export async function startOAuthLoopbackServer(options: {
  expectedState: string;
  timeoutMs?: number;
  portRange?: [number, number];
}): Promise<LoopbackServerHandle> {
  const minPort = options.portRange?.[0] ?? HYPERSKILL_PORT_MIN;
  const maxPort = options.portRange?.[1] ?? HYPERSKILL_PORT_MAX;
  const timeoutMs = options.timeoutMs ?? 5 * 60 * 1000;

  let resolveCode!: (value: { code: string; state: string }) => void;
  let rejectCode!: (err: Error) => void;
  const waitForCode = new Promise<{ code: string; state: string }>((res, rej) => {
    resolveCode = res;
    rejectCode = rej;
  });

  let settled = false;
  let timer: NodeJS.Timeout | null = null;

  const server = http.createServer((req, res) => {
    const result = validateOAuthCallbackRequest({
      url: req.url ?? '/',
      originHeader: req.headers.origin,
      expectedState: options.expectedState,
    });

    if (!result.valid) {
      const status = result.errorCode === 'FORBIDDEN_ORIGIN' ? 403 : 400;
      res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(result.errorMessage ?? 'Invalid OAuth callback');
      if (result.errorCode === 'OAUTH_ERROR' && !settled) {
        settled = true;
        if (timer) clearTimeout(timer);
        rejectCode(new HyperskillAuthError('OAUTH_ERROR', result.errorMessage ?? 'OAuth denied'));
      }
      return;
    }

    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(
      '<!doctype html><html><body style="font-family:sans-serif;padding:2rem;text-align:center">' +
        '<h2>Hyperskill Anywhere — Login Succeeded</h2>' +
        '<p>You can close this browser tab and return to your terminal or editor.</p>' +
        '</body></html>',
    );

    if (!settled) {
      settled = true;
      if (timer) clearTimeout(timer);
      resolveCode({ code: result.code!, state: result.state! });
    }
  });

  let boundPort: number | null = null;
  for (let port = minPort; port <= maxPort; port++) {
    const ok = await new Promise<boolean>((resolve) => {
      const onError = () => {
        server.off('listening', onListening);
        resolve(false);
      };
      const onListening = () => {
        server.off('error', onError);
        resolve(true);
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(port, HYPERSKILL_REDIRECT_HOST);
    });
    if (ok) {
      boundPort = port;
      break;
    }
  }

  if (boundPort === null) {
    throw new HyperskillAuthError(
      'NO_FREE_PORT',
      `No free loopback port available in ${minPort}..${maxPort} on ${HYPERSKILL_REDIRECT_HOST}`,
    );
  }

  timer = setTimeout(() => {
    if (!settled) {
      settled = true;
      server.close();
      rejectCode(new HyperskillAuthError('LOGIN_TIMEOUT', 'Timed out waiting for OAuth callback'));
    }
  }, timeoutMs);
  timer.unref();

  return {
    port: boundPort,
    redirectUri: buildRedirectUri(boundPort),
    waitForCode,
    close: async () => {
      if (timer) clearTimeout(timer);
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

export type FetchLike = typeof fetch;

export interface TokenResponseJson {
  access_token: string;
  refresh_token?: string;
  expires_in: number;
  error?: string;
  error_description?: string;
}

export interface ProfileApiResponse {
  profiles?: Array<{
    id: number;
    email?: string;
    fullname?: string;
    username?: string;
    is_guest?: boolean;
    project?: number | null;
    track_id?: number | null;
    track_title?: string | null;
    selected_tracks?: number[];
  }>;
}

export interface AuthManagerOptions {
  store?: CredentialStore;
  baseUrl?: string;
  fetchImpl?: FetchLike;
}

export class AuthManager {
  readonly store: CredentialStore;
  readonly baseUrl: string;
  private readonly fetchImpl: FetchLike;
  private refreshInFlight: Promise<StoredCredentials> | null = null;

  constructor(options: AuthManagerOptions = {}) {
    this.store = options.store ?? new CredentialStore();
    this.baseUrl = (options.baseUrl ?? HYPERSKILL_BASE_URL).replace(/\/+$/, '');
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async startManualLogin(port: number = HYPERSKILL_PORT_MIN): Promise<PendingOAuthState> {
    const pkce = generatePkcePair();
    const redirectUri = buildRedirectUri(port);
    const authUrl = buildAuthorizeUrl({
      redirectUri,
      state: pkce.state,
      codeChallenge: pkce.codeChallenge,
      baseUrl: this.baseUrl,
    });
    const pending: PendingOAuthState = {
      state: pkce.state,
      codeVerifier: pkce.codeVerifier,
      codeChallenge: pkce.codeChallenge,
      redirectUri,
      authUrl,
      createdAt: Date.now(),
    };
    await this.store.savePendingAuth(pending);
    return pending;
  }

  async completeManualLogin(codeOrUrl: string): Promise<StoredCredentials> {
    const pending = await this.store.loadPendingAuth();
    if (!pending) {
      throw new HyperskillAuthError(
        'NO_PENDING_AUTH',
        'No pending OAuth login found. Run "hyperskill login --manual" first.',
      );
    }
    const { code } = parseCodeOrRedirectUrl(codeOrUrl, pending.state);
    const creds = await this.exchangeAuthorizationCode({
      code,
      codeVerifier: pending.codeVerifier,
      redirectUri: pending.redirectUri,
    });
    await this.store.clearPendingAuth();
    return creds;
  }

  async loginWithLoopback(options: {
    openBrowser?: boolean;
    timeoutMs?: number;
    onAuthUrl?: (authUrl: string, redirectUri: string) => void;
  } = {}): Promise<StoredCredentials> {
    const pkce = generatePkcePair();
    const server = await startOAuthLoopbackServer({
      expectedState: pkce.state,
      timeoutMs: options.timeoutMs,
    });
    const authUrl = buildAuthorizeUrl({
      redirectUri: server.redirectUri,
      state: pkce.state,
      codeChallenge: pkce.codeChallenge,
      baseUrl: this.baseUrl,
    });

    // Persist pending state to 0600 file so if Android kills Termux in background,
    // the user can complete login with `hyperskill login --code "<pasted-url>"`!
    await this.store.savePendingAuth({
      state: pkce.state,
      codeVerifier: pkce.codeVerifier,
      codeChallenge: pkce.codeChallenge,
      redirectUri: server.redirectUri,
      authUrl,
      createdAt: Date.now(),
    });

    tryTermuxWakeLock(true);
    try {
      options.onAuthUrl?.(authUrl, server.redirectUri);
      if (options.openBrowser !== false) {
        openUrlInBrowser(authUrl);
      }
      const { code } = await server.waitForCode;
      const creds = await this.exchangeAuthorizationCode({
        code,
        codeVerifier: pkce.codeVerifier,
        redirectUri: server.redirectUri,
      });
      await this.store.clearPendingAuth();
      return creds;
    } finally {
      tryTermuxWakeLock(false);
      await server.close();
    }
  }

  async exchangeAuthorizationCode(params: {
    code: string;
    codeVerifier: string;
    redirectUri: string;
  }): Promise<StoredCredentials> {
    const body = new URLSearchParams({
      client_id: HYPERSKILL_CLIENT_ID,
      redirect_uri: params.redirectUri,
      code: params.code,
      grant_type: 'authorization_code',
      code_verifier: params.codeVerifier,
    });

    const resp = await this.fetchImpl(`${this.baseUrl}/oauth2/token/`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      },
      body: body.toString(),
    });

    const json = (await resp.json().catch(() => ({}))) as Partial<TokenResponseJson>;
    if (!resp.ok || !json.access_token) {
      throw new HyperskillAuthError(
        'TOKEN_EXCHANGE_FAILED',
        `OAuth token exchange failed (HTTP ${resp.status}): ${json.error_description ?? json.error ?? resp.statusText}`,
      );
    }

    const expiresIn = typeof json.expires_in === 'number' ? json.expires_in : 36000;
    const expiresAt = Math.floor(Date.now() / 1000) + expiresIn;
    return this.verifyAndStoreCredentials({
      accessToken: json.access_token,
      refreshToken: json.refresh_token,
      expiresAt,
    });
  }

  async loginWithToken(params: {
    accessToken: string;
    refreshToken?: string;
    expiresAt?: number;
  }): Promise<StoredCredentials> {
    const accessToken = params.accessToken.trim();
    if (!accessToken) {
      throw new HyperskillAuthError('EMPTY_TOKEN', 'Access token cannot be empty');
    }
    return this.verifyAndStoreCredentials({
      accessToken,
      refreshToken: params.refreshToken?.trim() || undefined,
      expiresAt: params.expiresAt ?? Math.floor(Date.now() / 1000) + 36000,
    });
  }

  async verifyAndStoreCredentials(creds: StoredCredentials): Promise<StoredCredentials> {
    const resp = await this.fetchImpl(`${this.baseUrl}/api/profiles/current`, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${creds.accessToken}`,
        Accept: 'application/json',
      },
    });

    if (!resp.ok) {
      throw new HyperskillAuthError(
        'PROFILE_VERIFICATION_FAILED',
        `Failed to verify Hyperskill session (HTTP ${resp.status})`,
      );
    }

    const data = (await resp.json()) as ProfileApiResponse;
    const profile = data.profiles?.[0];
    if (!profile) {
      throw new HyperskillAuthError('EMPTY_PROFILE', 'Hyperskill returned no user profile');
    }
    if (profile.is_guest === true) {
      await this.store.clearCredentials();
      throw new HyperskillAuthError(
        'GUEST_ACCOUNT',
        'Guest session rejected: please sign in to a real Hyperskill account in your browser and try again.',
      );
    }

    const verified: StoredCredentials = {
      ...creds,
      user: {
        id: profile.id,
        fullname: profile.fullname ?? '',
        username: profile.username ?? '',
        email: profile.email,
        trackId: profile.track_id ?? profile.selected_tracks?.[0] ?? null,
        trackTitle: profile.track_title ?? null,
        projectId: profile.project ?? null,
      },
    };
    await this.store.saveCredentials(verified);
    return verified;
  }

  isTokenExpiringSoon(creds: StoredCredentials, nowEpochSec = Math.floor(Date.now() / 1000)): boolean {
    if (!creds.expiresAt) return false;
    return nowEpochSec >= creds.expiresAt - TOKEN_REFRESH_BUFFER_SECONDS;
  }

  async getValidAccessToken(forceRefresh = false): Promise<string> {
    const creds = await this.store.loadCredentials();
    if (!creds) {
      throw new HyperskillAuthError('NOT_AUTHENTICATED', 'Not logged in. Run "hyperskill login".');
    }

    if (forceRefresh || this.isTokenExpiringSoon(creds)) {
      if (creds.refreshToken) {
        const refreshed = await this.refreshTokens(creds);
        return refreshed.accessToken;
      }
      if (forceRefresh) {
        throw new HyperskillAuthError(
          'SESSION_EXPIRED',
          'Access token expired and no refresh token is available. Run "hyperskill login".',
        );
      }
    }
    return creds.accessToken;
  }

  async refreshTokens(current?: StoredCredentials): Promise<StoredCredentials> {
    if (this.refreshInFlight) {
      return this.refreshInFlight;
    }

    this.refreshInFlight = (async () => {
      const creds = current ?? (await this.store.loadCredentials());
      if (!creds?.refreshToken) {
        throw new HyperskillAuthError(
          'NO_REFRESH_TOKEN',
          'Cannot refresh session: no refresh token stored. Run "hyperskill login".',
        );
      }

      const body = new URLSearchParams({
        grant_type: 'refresh_token',
        client_id: HYPERSKILL_CLIENT_ID,
        refresh_token: creds.refreshToken,
      });

      const resp = await this.fetchImpl(`${this.baseUrl}/oauth2/token/`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json',
        },
        body: body.toString(),
      });

      const text = await resp.text();
      let json: Partial<TokenResponseJson> = {};
      try {
        json = JSON.parse(text) as Partial<TokenResponseJson>;
      } catch {
        // Non-JSON response
      }

      if (!resp.ok || !json.access_token) {
        if (
          (resp.status === 400 || resp.status === 401 || resp.status === 403) &&
          json.error === 'invalid_grant'
        ) {
          await this.store.clearCredentials();
          throw new HyperskillAuthError(
            'INVALID_GRANT',
            'Hyperskill refresh token was revoked or expired (invalid_grant). Stored session cleared; please login again.',
          );
        }
        throw new HyperskillAuthError(
          'REFRESH_FAILED',
          `Token refresh failed (HTTP ${resp.status}): ${json.error_description ?? json.error ?? resp.statusText}`,
        );
      }

      const expiresIn = typeof json.expires_in === 'number' ? json.expires_in : 36000;
      const updated: StoredCredentials = {
        accessToken: json.access_token,
        refreshToken: json.refresh_token ?? creds.refreshToken,
        expiresAt: Math.floor(Date.now() / 1000) + expiresIn,
        user: creds.user,
      };
      await this.store.saveCredentials(updated);
      return updated;
    })();

    try {
      return await this.refreshInFlight;
    } finally {
      this.refreshInFlight = null;
    }
  }

  async logout(): Promise<void> {
    await this.store.clearCredentials();
    await this.store.clearPendingAuth();
  }
}
