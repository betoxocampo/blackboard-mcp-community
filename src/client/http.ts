import { setTimeout as delay } from 'node:timers/promises';
import { operation, checkSignal } from '../lib/operation.js';
import { expand } from './endpoints.js';
import { Session, extractXsrf } from '../auth/session.js';
import { refreshSession } from '../auth/saml.js';
import { isAcademicProfile, type Config } from '../config.js';
import { BlackboardError, sessionExpired, toBlackboardError } from '../lib/errors.js';
import { log } from '../lib/logger.js';

export interface RequestOptions {
  method?: string;
  /** Path relative to the instance origin, or an absolute URL on an allowed host. */
  path: string;
  query?: Record<string, string | number | boolean | undefined>;
  body?: unknown;
  /** Overrides the JSON default; used for form posts and file uploads. */
  headers?: Record<string, string>;
  /** Abort the request after this many ms. */
  timeoutMs?: number;
  /** Number of retry attempts for transient failures. */
  retries?: number;
  /** Suppress the automatic throw on 404, returning the response instead. */
  allowNotFound?: boolean;
  /**
   * Permits a non-GET request even when writes are disabled.
   *
   * Blackboard exposes two read operations behind non-GET verbs. The
   * `utilities/batch` fan-out (PUT) and the activity stream (POST). So those
   * must not be caught by the read-only guard.
   */
  forceAllowWrite?: boolean;
  /** Internal: set false on the post-renewal retry to prevent a refresh loop. */
  allowRefresh?: boolean;
}

export interface RawResponse {
  status: number;
  headers: Headers;
  url: string;
  body: Response;
}

/** `BodyInit` is not in scope without lib.dom, so derive it from `fetch`. */
type FetchBody = NonNullable<Parameters<typeof fetch>[1]>['body'];

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_RETRIES = 2;

/** Paths that mean "you are not signed in", whatever status code came with them. */
const LOGIN_PATH_MARKERS = [
  '/webapps/login',
  '/auth-saml/saml/login',
  '/adfs/ls',
  '/login.jsp',
  '/oidcAuth',
];

// A 403 may be a login page or a permission error. A short prefix is enough
// to check for login markers without buffering an unbounded error response.
async function forbiddenPrefix(res: Response) {
  const reader = res.body?.getReader();
  if (!reader) return '';
  let remaining = 32 * 1024;
  const decoder = new TextDecoder();
  let text = '';
  try {
    while (remaining > 0) {
      const { value, done } = await reader.read();
      if (done) break;
      text += decoder.decode(value.subarray(0, remaining), { stream: true });
      remaining -= value.byteLength;
    }
    return text + decoder.decode();
  } catch {
    return text;
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function requestError(error: unknown): BlackboardError {
  const cause = error instanceof Error ? error.cause : undefined;
  const networkError = toBlackboardError(cause);
  if (networkError.code === 'NETWORK') return networkError;
  const code = cause instanceof Error ? (cause as NodeJS.ErrnoException).code : undefined;
  if (code?.startsWith('UND_ERR_') && /SOCKET|TIMEOUT/.test(code)) {
    return new BlackboardError('NETWORK', 'The Blackboard connection was interrupted.', { cause: error });
  }
  if (error instanceof Error && ['AbortError', 'TimeoutError'].includes(error.name)) {
    return new BlackboardError('NETWORK', 'The Blackboard request was interrupted or timed out.', { cause: error });
  }
  return toBlackboardError(error);
}

export class HttpClient {
  /** Serialises requests lightly so we never hammer the tenant. */
  private inFlight = 0;
  private readonly maxConcurrent = 4;
  private readonly starts: number[] = [];
  private blockedUntil = 0;
  private epoch = 0;

  get generation() { return this.epoch; }
  invalidate() { this.epoch++; }

  /**
   * De-duplicates concurrent renewal attempts.
   *
   * When a session lapses, every in-flight request fails at once. Without this
   * they would each start their own SSO replay, stampeding the identity
   * provider and racing to overwrite the stored session.
   */
  private refreshing: Promise<boolean> | null = null;
  /** Consecutive failed renewals; drives the backoff. */
  private refreshFailures = 0;
  /** Earliest time another renewal may be attempted. */
  private nextRefreshAt = 0;
  private interactiveLoginRequired = false;
  private lastSuccessfulQueryAt: string | null = null;
  private readonly recentErrors: Array<{ code: string; at: string }> = [];

  constructor(
    readonly session: Session,
    readonly config: Config,
  ) {}

  healthSnapshot() {
    return {
      lastSuccessfulQueryAt: this.lastSuccessfulQueryAt,
      lastVerifiedRenewalAt: this.session.lastVerifiedRenewalAt,
      interactiveLoginRequired: this.interactiveLoginRequired,
      recentErrors: [...this.recentErrors],
    };
  }

  async adoptStoredSession(): Promise<boolean> {
    if (!await this.session.adoptIfNewer()) return false;
    this.invalidate();
    this.interactiveLoginRequired = false;
    this.refreshFailures = 0;
    this.nextRefreshAt = 0;
    return true;
  }

  private observeError(error: BlackboardError): BlackboardError {
    if (['NOT_AUTHENTICATED', 'SESSION_EXPIRED', 'FORBIDDEN'].includes(error.code)) this.invalidate();
    this.recentErrors.push({ code: error.code, at: new Date().toISOString() });
    if (this.recentErrors.length > 8) this.recentErrors.shift();
    return error;
  }

  /**
   * Renews the session silently.
   *
   * Returns false when renewal did not happen, so callers surface the original
   * SESSION_EXPIRED with its instruction to re-run `auth login`.
   *
   * Failure never disables renewal for good. This client lives as long as the
   * MCP server, which runs for days across laptop sleeps and network changes,
   * so a counter that gave up after a few failures turned one bad moment (Wi-Fi
   * not yet back after wake) into "never renews again until restarted". Failures
   * back off instead, and every attempt first checks whether the user has signed
   * in again in the meantime.
   */
  async tryRefresh(): Promise<boolean> {
    if (this.refreshing) return this.refreshing;

    this.refreshing = this.renew();
    try {
      return await this.refreshing;
    } finally {
      this.refreshing = null;
    }
  }

  private async renew(): Promise<boolean> {
    // A fresh `auth login` (or a sibling process's renewal) already fixed it.
    if (await this.adoptStoredSession()) return true;

    if (this.interactiveLoginRequired || Date.now() < this.nextRefreshAt) return false;

    let result;
    try {
      result = await refreshSession(this.session, { force: true });
    } catch (error) {
      this.nextRefreshAt = Date.now() + 30_000;
      throw error;
    }
    if (result.ok) {
      this.invalidate();
      this.refreshFailures = 0;
      this.nextRefreshAt = 0;
      return true;
    }

    this.refreshFailures += 1;
    this.interactiveLoginRequired = result.needsInteractiveLogin === true;
    log.warn('Silent session renewal failed', { interactive: this.interactiveLoginRequired });
    // Explicit interactive sign-in stays blocked until a new session is adopted.
    const delay = Math.min(30_000 * 2 ** (this.refreshFailures - 1), 10 * 60_000);
    this.nextRefreshAt = Math.max(Date.now() + delay,result.retryAt ?? 0);
    return false;
  }

  private allowedHost(host: string): boolean {
    const base = new URL(this.session.baseUrl).hostname;
    if (host === base) return true;
    if (isAcademicProfile()) return this.config.extraHosts.includes(host);
    // SaaS tenants serve attachments from sibling hosts and CloudFront.
    if (host.endsWith('.blackboard.com')) return true;
    if (host.endsWith('.bbcdn.io')) return true;
    if (host.endsWith('.cloudfront.net')) return true;
    return this.config.extraHosts.includes(host);
  }

  resolve(path: string, query?: RequestOptions['query']): URL {
    const url = /^https?:\/\//i.test(path)
      ? new URL(path)
      : new URL(path.startsWith('/') ? path : `/${path}`, this.session.baseUrl);
    if (url.protocol !== 'https:' || url.username || url.password ||
        (url.hostname === new URL(this.session.baseUrl).hostname && url.origin !== this.session.baseUrl)) {
      throw new BlackboardError('BAD_INPUT', 'The requested URL must use HTTPS without embedded credentials.');
    }
    if (!this.allowedHost(url.hostname)) {
      throw new BlackboardError('BAD_INPUT', `Refusing to send session cookies to ${url.hostname}.`, {
        hint: `Only ${new URL(this.session.baseUrl).hostname} and known Blackboard file hosts are allowed. Add the host to "extraHosts" in your config if it is legitimate.`,
      });
    }
    for (const [k, v] of Object.entries(query ?? {})) {
      if (v !== undefined) url.searchParams.set(k, String(v));
    }
    return url;
  }

  // Recheck both limits after every wait. Sleeping contenders cannot reserve
  // the same slot. Permit short bursts, then pace at roughly the original 8/s.
  private async throttle<T>(fn: () => Promise<T>): Promise<T> {
    const signal = operation.getStore()?.signal;
    for (;;) {
      checkSignal(signal);
      const now = Date.now();
      while (this.starts.length && this.starts[0]! <= now - 1080) this.starts.shift();
      const wait = Math.max(this.blockedUntil - now, this.starts.length >= 9 ? this.starts[0]! + 1080 - now : 0);
      if (wait > 5000) throw new BlackboardError('RATE_LIMITED', 'Retry after ' + new Date(this.blockedUntil).toISOString());
      if (wait <= 0 && this.inFlight < this.maxConcurrent) break;
      await delay(wait || 10, undefined, { signal });
    }
    this.inFlight++;
    this.starts.push(Date.now());
    try { return await fn(); } finally { this.inFlight--; }
  }

  private defer(header: string | null) {
    const now = Date.now();
    const until = header && /^\d+$/.test(header) ? now + Number(header) * 1000 : Date.parse(header ?? '');
    this.blockedUntil = Math.max(this.blockedUntil,
      Number.isFinite(until) && until <= 8.64e15 ? until : now + 1000);
  }

  request(opts: RequestOptions): Promise<RawResponse> {
    return this.readWithRetry(opts, async (response) => response);
  }

  private async readWithRetry<T>(opts: RequestOptions, read: (response: RawResponse) => Promise<T>): Promise<T> {
    // Never replay a mutation, including after a timeout or session renewal.
    const method = (opts.method ?? 'GET').toUpperCase();
    const safeBatch = method === 'PUT' && opts.path === expand('batch') && Array.isArray(opts.body) &&
      opts.body.length <= 20 && opts.body.every(r => r?.method === 'GET' && /^v\d+\//.test(r.relativeUrl) && !r.relativeUrl.includes('..'));
    const safeStream = method === 'POST' && opts.path === expand('stream') &&
      (opts.body as { retrieveOnly?: boolean })?.retrieveOnly === true;
    if (opts.forceAllowWrite && !safeBatch && !safeStream) throw new BlackboardError('FORBIDDEN', 'Unsupported read operation.');
    if (!opts.forceAllowWrite && !['GET','HEAD'].includes(method)) {
      this.invalidate();
      opts = { ...opts, retries: 0, allowRefresh: false };
    }
    const retries = Math.max(0, Math.min(3, opts.retries ?? DEFAULT_RETRIES));
    let lastError: BlackboardError | undefined;

    for (let attempt = 0; attempt <= retries; attempt += 1) {
      if (attempt > 0) {
        const backoff = Math.min(2 ** attempt * 400, 5_000) + Math.random() * 200;
        log.debug(`Retrying Blackboard request in ${Math.round(backoff)}ms`, { attempt });
        const signal = operation.getStore()?.signal;
        try {
          await delay(backoff, undefined, { signal });
        } catch (error) {
          checkSignal(signal);
          throw error;
        }
      }
      let jar = this.session.jar;
      try {
        return await this.throttle(async () => {
          jar = this.session.jar;
          return read(await this.attempt(opts));
        });
      } catch (err) {
        checkSignal();
        const be = requestError(err);
        lastError = be;

        // An expired session is recoverable without the user: replay the
        // institution's SSO chain, then retry the request once.
        if (be.code === 'SESSION_EXPIRED' && opts.allowRefresh !== false) {
          try {
            if (jar !== this.session.jar || await this.tryRefresh()) {
              log.info('Session renewed; retrying Blackboard request');
              return await this.throttle(async () => read(await this.attempt(opts)));
            }
          } catch (retryError) {
            throw this.observeError(requestError(retryError));
          }
          throw this.observeError(be);
        }

        // Other auth failures and client errors will not fix themselves.
        if ((be.status !== undefined && be.status < 500 && be.status !== 429) ||
            (this.blockedUntil - Date.now() > 5000) ||
            !['RATE_LIMITED', 'UPSTREAM', 'NETWORK'].includes(be.code)) throw this.observeError(be);
      }
    }
    throw this.observeError(toBlackboardError(lastError));
  }

  private async attempt(opts: RequestOptions, redirects = 0): Promise<RawResponse> {
    const url = this.resolve(opts.path, opts.query);
    const method = (opts.method ?? 'GET').toUpperCase();

    if (method !== 'GET' && method !== 'HEAD' && !this.config.allowWrites && !opts.forceAllowWrite) {
      throw new BlackboardError('FORBIDDEN', `Write requests are disabled (${method} ${url.pathname}).`, {
        hint: 'This server is read-only by default. Set BLACKBOARD_MCP_ALLOW_WRITES=1 to permit writes.',
      });
    }

    const sendSession = url.origin === this.session.baseUrl;
    if (sendSession) await this.adoptStoredSession();
    const jar = this.session.jar;
    if (!sendSession && method !== 'GET' && method !== 'HEAD') {
      throw new BlackboardError('FORBIDDEN', 'Requests outside the Blackboard origin are limited to file reads.');
    }
    const headers: Record<string, string> = {
      'User-Agent': this.session.userAgent,
      Accept: 'application/json, text/plain, */*',
      'Accept-Language': 'en-US,en;q=0.9',
      ...(sendSession ? { Cookie: await this.session.cookieHeader(url.toString()) } : {}),
      ...opts.headers,
    };
    if (!sendSession) {
      for (const key of Object.keys(headers)) {
        if (/^(cookie|authorization|proxy-authorization|referer|origin|x-blackboard-xsrf)$/i.test(key)) delete headers[key];
      }
    }

    // Blackboard's Ultra API rejects non-GET requests that lack the echoed
    // CSRF token or an same-origin Origin header.
    if (sendSession && method !== 'GET' && method !== 'HEAD') {
      if (this.session.xsrfToken) headers['X-Blackboard-XSRF'] = this.session.xsrfToken;
      headers.Origin ??= this.session.baseUrl;
      headers.Referer ??= `${this.session.baseUrl}/ultra`;
    }

    let payload: FetchBody;
    if (opts.body !== undefined) {
      if (typeof opts.body === 'string' || opts.body instanceof Uint8Array) {
        payload = opts.body as FetchBody;
      } else if (opts.body instanceof FormData || opts.body instanceof URLSearchParams) {
        payload = opts.body;
      } else {
        payload = JSON.stringify(opts.body);
        headers['Content-Type'] ??= 'application/json';
      }
    }

    const timeout = AbortSignal.timeout(opts.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    const caller = operation.getStore()?.signal;
    const signal = caller ? AbortSignal.any([timeout, caller]) : timeout;

    let res: Response;
    try {
      res = await fetch(url, {
        method,
        headers,
        body: payload,
        redirect: 'manual',
        signal,
      });
    } catch (err) {
      if (signal.aborted) {
        throw new BlackboardError('NETWORK', 'Blackboard request timed out.', {
          hint: 'The tenant may be slow or unreachable. Try again, or raise timeoutMs.',
          cause: err,
        });
      }
      throw requestError(err);
    }

    if (sendSession && !opts.forceAllowWrite && method!=='GET' && method!=='HEAD') this.invalidate();
    if (sendSession && res.ok && jar === this.session.jar) await this.absorbCookies(res, url.toString());

    // Return the body to the caller on success or an explicitly requested 404.
    // A redirect or rejected request must not leave a response stream open.
    const loginPage = this.looksLikeLogin(new URL(res.url || url).pathname);
    const discard = !res.ok && res.status !== 403 && !(res.status === 404 && opts.allowNotFound);
    if (loginPage || discard) void res.body?.cancel().catch(() => {});

    // Manual redirect handling so we can re-authorise cookies per hop and
    // notice when we are being bounced to an SSO login page.
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('location');
      if (location) {
        const next = new URL(location, url);
        if (this.looksLikeLogin(next.pathname + next.search)) throw sessionExpired();
        if (method !== 'GET' && method !== 'HEAD') {
          throw new BlackboardError('UPSTREAM', 'Write redirected. Verify in Blackboard before taking further action.');
        }
        if ((opts.retries ?? DEFAULT_RETRIES) >= 0) {
          if (redirects >= 5) throw new BlackboardError('UPSTREAM', 'Too many redirects from Blackboard.');
          return this.attempt({
            ...opts,
            path: next.toString(),
            query: undefined,
            // A 303/302 after a POST becomes a GET, per fetch semantics.
            method: res.status === 303 || res.status === 302 ? 'GET' : method,
            body: res.status === 303 || res.status === 302 ? undefined : opts.body,
            retries: 0,
          }, redirects + 1);
        }
      }
    }

    if (loginPage || res.status === 401) throw sessionExpired();

    if (res.status === 403) {
      // Blackboard uses 403 both for "expired" and for genuine permission gaps.
      const text = await forbiddenPrefix(res);
      if (/session (?:has )?expired|not authenticated|sign in required|login required/i.test(text) || this.looksLikeLogin(text)) throw sessionExpired();
      throw new BlackboardError('FORBIDDEN', 'Access denied for this resource.', {
        status: res.status,
        hint: 'Your account may not have permission for this course or resource.',
      });
    }

    if (res.status === 404) {
      if (opts.allowNotFound) return { status: 404, headers: res.headers, url: res.url, body: res };
      throw new BlackboardError('NOT_FOUND', 'Resource not found.', { status: 404 });
    }

    if (res.status === 429) {
      this.defer(res.headers.get('retry-after'));
      throw new BlackboardError('RATE_LIMITED', 'Blackboard is rate limiting this session.', {
        status: 429,
        hint: 'Wait until '+new Date(this.blockedUntil).toISOString()+' or later before retrying.',
      });
    }

    if (res.status >= 500) {
      if (res.headers.has('retry-after')) this.defer(res.headers.get('retry-after'));
      throw new BlackboardError('UPSTREAM', `Blackboard returned ${res.status}.`, {
        status: res.status,
      });
    }

    if (!res.ok) {
      throw new BlackboardError('UPSTREAM', `Unexpected Blackboard response ${res.status}.`, {
        status: res.status,
      });
    }

    return { status: res.status, headers: res.headers, url: res.url || url.toString(), body: res };
  }

  private looksLikeLogin(pathAndQuery: string): boolean {
    return LOGIN_PATH_MARKERS.some((m) => pathAndQuery.startsWith(m) || pathAndQuery.includes(m));
  }

  /** Keeps the jar current so rotating session cookies survive across calls. */
  private async absorbCookies(res: Response, url: string): Promise<void> {
    const setCookies = res.headers.getSetCookie?.() ?? [];
    if (setCookies.length === 0) return;
    const jar = this.session.jar;
    for (const raw of setCookies) {
      await jar.setCookie(raw, url, { ignoreError: true });
    }
    const token = await extractXsrf(jar, this.session.baseUrl);
    if (jar !== this.session.jar) return;
    this.session.xsrfToken = token;
    if (this.session.user?.id) await this.session.persist();
  }

  async json<T>(opts: RequestOptions): Promise<T> {
    return this.readWithRetry(opts, async (res) => {
      const text = await res.body.text();
      if (!text) return undefined as T;
      try {
        const result = JSON.parse(text) as T;
        if (res.status >= 200 && res.status < 300) this.lastSuccessfulQueryAt = new Date().toISOString();
        return result;
      } catch {
        const html = /<\s*(?:!doctype\s+html|html|head|body|form)\b/i.test(text);
        const login = this.looksLikeLogin(text) || /<input\b[^>]*\btype\s*=\s*["']?password\b/i.test(text);
        if (html && login) throw sessionExpired();
        throw new BlackboardError('UPSTREAM', 'Blackboard did not return the expected JSON response.');
      }
    });
  }

  async text(opts: RequestOptions): Promise<string> {
    const res = await this.request(opts);
    return res.body.text();
  }

  async bytes(opts: RequestOptions): Promise<{ data: Buffer; headers: Headers; url: string }> {
    const res = await this.request(opts);
    const buf = Buffer.from(await res.body.arrayBuffer());
    return { data: buf, headers: res.headers, url: res.url };
  }
}
