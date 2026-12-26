import { note } from '../lib/operation.js';
import { Session } from '../auth/session.js';
import { loadConfigOrNull, type Config } from '../config.js';
import { HttpClient } from './http.js';
import { expand } from './endpoints.js';
import { notConfigured, BlackboardError, toBlackboardError } from '../lib/errors.js';
import { log } from '../lib/logger.js';
import type {
  Paged, BbUser, BbCourse, BbTerm, BbMembership, BbContent, BbAttachment,
  BbGradeColumn, BbGrade, BbAttempt, BbAttemptFile, BbAnnouncement,
  BbCalendarItem, BbTodoItem, BbTodoResponse, BbConversation,
  BbConversationMessage, BbForumMessage, BbAttendanceRecord, BbStreamResponse,
  BbFileDetail, BbGradeSchema, BbSubmissionService, BbGradeAttemptRow,
  BbQuestionAttempt, BbAnswerGrade, BbGroup, BbGroupSet,
} from './types.js';

export * from './types.js';
export { HttpClient } from './http.js';

export interface ListOptions {
  /** Max rows to return across all pages. Defaults to config.pageSize. */
  limit?: number;
  offset?: number;
}

/** One read in a `utilities/batch` fan-out. */
export interface BatchRequest {
  method: 'GET';
  /** Version-relative, e.g. `v1/courses/_12345_1/gradebook/columns?limit=100`. */
  relativeUrl: string;
}

export interface BatchResult<T = unknown> {
  status?: number;
  code?: number;
  body?: T;
}

/**
 * Moves action-bucket items whose column has a recorded submission into the
 * `submitted` bucket. Pure, so it is unit-testable without a live session.
 */
export function rebucketSubmitted(
  items: BbTodoItem[],
  submittedColumns: ReadonlySet<string>,
): BbTodoItem[] {
  return items.map((i) =>
    (i._bucket === 'overdue' || i._bucket === 'dueToday') &&
    i.column?.id &&
    submittedColumns.has(i.column.id)
      ? { ...i, _bucket: 'submitted' as const }
      : i,
  );
}

function ownGrades(rows: BbGrade[], uid: string, course: string, column?: string) {
  if (rows.some(g => (g.userId && g.userId !== uid) || (g.courseId && g.courseId !== course) ||
      (column && g.columnId && g.columnId !== column)))
    throw new BlackboardError('FORBIDDEN','Unexpected grade owner or course.');
  return rows;
}

export class BlackboardClient {
  private selfCache: BbUser | null = null;
  private identityJar?: object;
  private verifiedUntil = 0;
  private identityGeneration?: number;
  private courseNameCache = new Map<string, string>();

  constructor(
    readonly http: HttpClient,
    readonly config: Config,
  ) {}

  static async create(): Promise<BlackboardClient> {
    const config = loadConfigOrNull();
    if (!config) throw notConfigured();
    const session = await Session.load();
    if (session.baseUrl !== config.baseUrl) {
      throw new BlackboardError('NOT_AUTHENTICATED', 'Stored session belongs to a different instance.', {
        hint: `Session is for ${session.baseUrl} but config points at ${config.baseUrl}. Run \`blackboard-mcp-community auth login\` again.`,
      });
    }
    return new BlackboardClient(new HttpClient(session, config), config);
  }

  // ── pagination ──────────────────────────────────────────────────────────

  /**
   * Walks the `paging.nextPage` chain until `limit` rows are collected.
   *
   * The v1 API reports no-more-pages as an *empty string* rather than a missing
   * field, and caps `limit` server-side, so we always page rather than asking
   * for everything at once.
   */
  async paginate<T>(
    path: string,
    opts: ListOptions & { query?: Record<string, string | number | boolean | undefined> } = {},
  ): Promise<T[]> {
    const limit = opts.limit ?? this.config.pageSize;
    const out: T[] = [];
    let offset = opts.offset ?? 0;
    const visited = new Set<string>();
    let next: string | undefined = path;
    let query: Record<string, string | number | boolean | undefined> | undefined = {
      ...opts.query,
      limit: Math.min(limit, 100),
      offset,
    };

    for (let guard = 0; next && out.length < limit && guard < 50; guard += 1) {
      const page: Paged<T> = await this.http.json<Paged<T>>({ path: next, query });
      if (!Array.isArray(page?.results)) throw new BlackboardError('UPSTREAM', 'Missing results in Blackboard page.');
      const rows = page.results;
      out.push(...rows);
      query = undefined; // nextPage already carries its own query string.
      if (!rows.length) {
        if (page.paging?.nextPage || (page.paging?.count??0)>offset) note('pagination','EMPTY_CONTINUATION');
        break;
      }

      // A link that does not move forward is not a next page. The calendar
      // returns every entry in the window on the first page, whatever `limit`
      // says, and still offers a nextPage: one that drops `since` and restarts
      // at offset 0. Following it fetched the user's entire calendar history,
      // so `bb_calendar` showed entries from years before the window.
      const link = page?.paging?.nextPage || undefined;
      const linkOffset = link ? offsetOf(link) : undefined;
      if (linkOffset !== undefined && linkOffset <= offset) { note('pagination','NON_ADVANCING'); break; }
      if (!link && (page.paging?.count??0)>offset+rows.length) note('pagination','MISSING_CONTINUATION');
      if (linkOffset !== undefined) offset = linkOffset;
      if (link) {
        const target = new URL(link, this.config.baseUrl);
        const original = new URL(path, this.config.baseUrl);
        if (target.origin !== original.origin || target.pathname !== original.pathname ||
            target.username || target.password || visited.has(target.href)) {
          throw new BlackboardError('UPSTREAM', 'Unexpected or repeated page link.');
        }
        visited.add(target.href);
        for (const [key, value] of Object.entries(opts.query ?? {})) {
          if (value === undefined) continue;
          if (target.searchParams.has(key) && target.searchParams.get(key) !== String(value)) {
            throw new BlackboardError('UPSTREAM', 'Page link changed query scope.');
          }
        }
        query = opts.query;
      }
      next = link;
    }
    if ((next && out.length >= limit) || out.length > limit || visited.size >= 50) note('pagination', 'LIMIT');
    return out.slice(0, limit);
  }

  /** Total row count for a list endpoint, without fetching the rows. */
  async count(path: string, query?: Record<string, string | number | undefined>): Promise<number> {
    const page = await this.http.json<Paged<unknown>>({
      path,
      query: { ...query, limit: 1, includeCount: true },
    });
    return page?.paging?.count ?? page?.results?.length ?? 0;
  }

  /**
   * Fans out up to ~20 reads in a single round trip via `utilities/batch`.
   *
   * This is how the Ultra front end avoids N+1 storms, and it is the difference
   * between "list every deadline across 8 courses" taking one request or twenty.
   * `relativeUrl` is version-relative (`v1/...`), not absolute.
   */
  async batch<T = unknown>(requests: BatchRequest[]): Promise<Array<BatchResult<T>>> {
    if (requests.length === 0) return [];
    const CHUNK = 20;
    const out: Array<BatchResult<T>> = [];
    for (let i = 0; i < requests.length; i += CHUNK) {
      const slice = requests.slice(i, i + CHUNK);
      // The batch endpoint is a PUT but performs only the reads it is given, so
      // it must bypass the read-only write guard.
      const res = await this.http.json<Array<BatchResult<T>> | { results?: Array<BatchResult<T>> }>({
        method: 'PUT',
        path: expand('batch'),
        query: { xb: 0 },
        body: slice,
        headers: { 'Content-Type': 'application/json;charset=UTF-8' },
        forceAllowWrite: true,
      });
      const rows = Array.isArray(res) ? res : (res?.results ?? []);
      if (!Array.isArray(rows) || rows.length !== slice.length) throw new BlackboardError('UPSTREAM', 'Incomplete batch response.');
      out.push(...rows);
    }
    return out;
  }

  // ── session ─────────────────────────────────────────────────────────────

  /**
   * Seconds until the session expires; 0 or negative means already gone.
   *
   * Blackboard answers with `{timeBeforeTimeout, timeBeforeTimeoutToShowWarning}`
   * in **milliseconds**. A fresh session reads about 10,800,000 (three hours).
   * Other shapes are tolerated because this is an internal endpoint.
   */
  async sessionSecondsRemaining(): Promise<number> {
    const res = await this.http.json<
      number | { timeBeforeTimeout?: number; seconds?: number; value?: number }
    >({ path: expand('sessionTtl'), retries: 0, allowRefresh: false });

    const remaining = typeof res === 'number' ? res : typeof res?.timeBeforeTimeout === 'number'
      ? Math.ceil(res.timeBeforeTimeout / 1000) : res?.seconds ?? res?.value;
    if (typeof remaining !== 'number' || !Number.isFinite(remaining)) {
      throw new BlackboardError('UPSTREAM', 'Blackboard did not report the session timeout.');
    }
    if (remaining <= 0) this.http.invalidate();
    return remaining;
  }

  /** Extends the session without doing real work. */
  async keepAlive(): Promise<void> {
    await this.http.request({
      path: expand('sessionKeepAlive'),
      retries: 0,
      allowNotFound: true,
      allowRefresh: false,
    });
  }

  /**
   * Keeps the session alive for as long as the process runs.
   *
   * Two mechanisms, because they cover different failures:
   *
   *  - **Keep-alive** pings Blackboard's own endpoint, which resets the
   *    inactivity timer. A session that is merely idle never expires.
   *  - **Silent renewal** replays the institution's SSO chain, which recovers a
   *    session that expired anyway (laptop asleep, absolute-lifetime cap).
   *
   * Returns a stop function.
   */
  startSessionKeeper(opts: { intervalMs?: number; thresholdSeconds?: number } = {}): () => void {
    const interval = opts.intervalMs ?? 10 * 60_000;
    const threshold = opts.thresholdSeconds ?? 20 * 60;
    let stopped = false;
    let checking = false;

    const renewExpired = async (): Promise<void> => {
      const renewed = await this.http.tryRefresh();
      const { interactiveLoginRequired } = this.http.healthSnapshot();
      if (renewed) log.info('Session restored');
      else if (interactiveLoginRequired) log.info('Blackboard requires interactive sign-in');
    };

    const tick = async (): Promise<void> => {
      if (stopped || checking) return;
      checking = true;
      try {
        // The user may have signed in again since this process started.
        await this.http.adoptStoredSession();
        const remaining = await this.sessionSecondsRemaining();
        if (remaining <= 0) {
          await renewExpired();
          return;
        }
        if (remaining < threshold) {
          log.debug(`Session has ${Math.round(remaining / 60)} min left; pinging keep-alive`);
          await this.keepAlive();
        }
      } catch (err) {
        const { code } = toBlackboardError(err);
        log.debug('Session keeper check failed', { code });
        if (code === 'SESSION_EXPIRED') await renewExpired().catch(() => {});
      } finally {
        checking = false;
      }
    };

    const timer = setInterval(() => void tick(), interval);
    // Never hold the event loop open on this alone.
    timer.unref?.();
    void tick();

    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }

  // ── identity ────────────────────────────────────────────────────────────

  async whoami(): Promise<BbUser> {
    await this.http.adoptStoredSession?.();
    if (
      this.selfCache &&
      this.selfCache.id === this.http.session.user?.id &&
      this.identityJar === this.http.session.jar &&
      this.identityGeneration === this.http.generation &&
      Date.now() < this.verifiedUntil
    ) return this.selfCache;
    this.courseNameCache.clear();
    const user = await this.http.json<BbUser>({
      path: expand('self'),
      query: { expand: 'systemRoles,insRoles' },
    });
    if (!user?.id || (this.http.session.user?.id && user.id !== this.http.session.user.id)) {
      this.http.invalidate();
      throw new BlackboardError('NOT_AUTHENTICATED', 'Blackboard did not verify the configured account.');
    }
    this.selfCache = user;
    this.identityJar = this.http.session.jar;
    this.identityGeneration = this.http.generation;
    this.verifiedUntil = Date.now() + 60_000;
    this.http.session.user = {
      id: user.id,
      userName: user.userName,
      displayName: displayName(user),
    };
    await this.http.session.persist();
    return user;
  }

  async selfId(): Promise<string> {
    return (await this.whoami()).id;
  }

  async getUser(userId: string): Promise<BbUser> {
    return this.http.json<BbUser>({ path: expand('user', { userId }) });
  }

  // ── courses ─────────────────────────────────────────────────────────────

  /**
   * The user's course memberships, with each course expanded.
   *
   * `includeCount` plus a high limit is what the Ultra course list itself does;
   * follow same-origin continuation links when the tenant caps the page.
   */
  async listCourses(
    opts: { userId?: string; includeHidden?: boolean; availableOnly?: boolean; organizations?: 'exclude' | 'only' | 'include' } = {},
  ): Promise<BbMembership[]> {
    const query = {
      limit: 100,
      expand: 'course.effectiveAvailability,course.permissions,courseRole',
      includeCount: true,
    };

    // `/users/me/memberships` is the tidier path but is not present on every
    // Learn release, so fall back to the id-scoped form, which is.
    let membershipPath = expand('selfMemberships');
    let page: Paged<BbMembership>;
    if (opts.userId) {
      page = await this.http.json<Paged<BbMembership>>({
        path: expand('userMemberships', { userId: opts.userId }),
        query,
      });
    } else {
      try {
        page = await this.http.json<Paged<BbMembership>>({
          path: expand('selfMemberships'),
          query,
        });
      } catch (err) {
        const code = err instanceof BlackboardError ? err.code : '';
        if (code !== 'NOT_FOUND' && code !== 'FORBIDDEN') throw err;
        log.debug('users/me/memberships unavailable; falling back to the id-scoped path');
        page = await this.http.json<Paged<BbMembership>>({
          path: membershipPath = expand('userMemberships', { userId: await this.selfId() }),
          query,
        });
      }
    }
    if (!Array.isArray(page?.results)) throw new BlackboardError('UPSTREAM', 'Missing course memberships.');
    let rows = page.results;
    if (page.paging?.nextPage || (page.paging?.count ?? 0) > rows.length) {
      const expected = opts.userId ? expand('userMemberships', {userId: opts.userId}) : membershipPath;
      const link = page.paging?.nextPage;
      if (!link || !rows.length) throw new BlackboardError('UPSTREAM', 'Incomplete memberships page.');
      const next = new URL(link, this.config.baseUrl);
      if (next.origin !== this.config.baseUrl || next.pathname !== expected || offsetOf(link) === 0)
        throw new BlackboardError('UPSTREAM', 'Invalid membership continuation.');
      const more = await this.paginate<BbMembership>(link, { limit: 5000, offset: offsetOf(link) ?? rows.length,
        query: { expand:query.expand, includeCount:true } });
      rows = rows.concat(more);
      if ((page.paging?.count ?? 0) > rows.length) throw new BlackboardError('UPSTREAM', 'Incomplete course list.');
    }

    for (const m of rows) {
      if (m.course?.id) {
        this.courseNameCache.set(m.course.id, courseLabel(m.course));
      }
    }

    if (!opts.includeHidden) rows = rows.filter((m) => !m.userHasHidden);
    if (opts.availableOnly) {
      rows = rows.filter((m) => m.isAvailable !== false && m.course?.isAvailable !== false);
    }
    const orgMode = opts.organizations ?? 'exclude';
    if (orgMode === 'exclude') rows = rows.filter((m) => !m.course?.isOrganization);
    if (orgMode === 'only') rows = rows.filter((m) => m.course?.isOrganization);

    return rows;
  }

  async getCourse(courseId: string): Promise<BbCourse> {
    const course = await this.http.json<BbCourse>({ path: expand('course', { courseId }) });
    this.courseNameCache.set(courseId, courseLabel(course));
    return course;
  }

  /** Best-effort human label for a course id, using whatever is already cached. */
  async courseName(courseId: string): Promise<string> {
    const cached = this.courseNameCache.get(courseId);
    if (cached) return cached;
    try {
      return courseLabel(await this.getCourse(courseId));
    } catch (error) {
      note('course label', error);
      return courseId;
    }
  }

  async listTerms(opts: ListOptions = {}): Promise<BbTerm[]> {
    return this.paginate<BbTerm>(expand('terms'), opts);
  }

  /**
   * Course participants. With `groupId`, only the members of that group: the
   * Ultra group page asks the roster for exactly this, with
   * `membershipAvailable=true`, and that works for a student.
   */
  async listRoster(
    courseId: string,
    opts: ListOptions & { groupId?: string } = {},
  ): Promise<BbMembership[]> {
    const { groupId, ...list } = opts;
    return this.paginate<BbMembership>(expand('courseRoster', { courseId }), {
      ...list,
      query: {
        expand: 'user,courseRole',
        ...(groupId ? { groupId, membershipAvailable: true } : {}),
      },
    });
  }

  /** Group sets (sign-up sheets) with their group and student counts. */
  async listGroupSets(courseId: string): Promise<BbGroupSet[]> {
    return this.paginate<BbGroupSet>(expand('courseGroupSets', { courseId }), {
      limit: 100,
      query: { expand: 'studentCount,groupCount,signUpSheet', sort: 'title(asc),id(desc)' },
    });
  }

  /**
   * Groups with, by default, who is in each one.
   *
   * Plain `GET groups` gives a student only names and capacity, and the
   * `/public/v1/.../groups/{id}/users` route answers 403. The Ultra sign-up page
   * gets the members from `expand=memberships&membershipAvailable=true`, so this
   * sends the same. Where a tenant still omits them, it falls back to the roster
   * filtered by group, which is what the page's "members" panel does.
   */
  async listGroups(courseId: string, opts: { members?: boolean } = {}): Promise<BbGroup[]> {
    const withMembers = opts.members !== false;
    const groups = await this.paginate<BbGroup>(expand('courseGroups', { courseId }), {
      limit: 200,
      query: {
        expand: withMembers ? 'studentCount,memberships,signUpSheet' : 'studentCount,signUpSheet',
        membershipAvailable: true,
      },
    });
    if (!withMembers) return groups;

    await Promise.all(
      groups
        .filter((g) => g.memberships === undefined && (g.studentCount ?? 1) > 0)
        .map(async (g) => {
          const roster = await this.listRoster(courseId, { groupId: g.id, limit: 100 }).catch(
            err => { note('group members', err); return undefined; },
          );
          if (roster) {
            g.memberships = roster.map((m) => ({ userId: m.userId, groupId: g.id, membershipId: m.id }));
          }
        }),
    );
    return groups;
  }

  /** @deprecated Use `listGroups`, which is typed and can include the members. */
  async listCourseGroups(courseId: string, opts: ListOptions = {}): Promise<unknown[]> {
    return this.paginate(expand('courseGroups', { courseId }), opts);
  }

  async listCourseTools(courseId: string): Promise<unknown[]> {
    return this.paginate(expand('courseTools', { courseId }), { limit: 100 });
  }

  // ── content ─────────────────────────────────────────────────────────────

  /** Top-level items of a course outline. */
  async listTopLevelContents(courseId: string, opts: ListOptions = {}): Promise<BbContent[]> {
    const rows = await this.paginate<BbContent>(expand('contentsRoot', { courseId }), {
      limit: opts.limit ?? 200,
      offset: opts.offset,
      query: {
        '@view': 'Summary',
        expand: 'assignedGroups,selfEnrollmentGroups.group,gradebookCategory',
        includeInActivityTracking: true,
      },
    });
    return rows.map((c) => ({ ...c, _courseId: courseId, _depth: 0 }));
  }

  /**
   * Items under the `INTERACTIVE` root: discussions, journals and other
   * participation activities, which Ultra deliberately keeps out of the course
   * outline. Absent on tenants with the feature disabled, hence the soft fail.
   */
  async listInteractiveContents(courseId: string, opts: ListOptions = {}): Promise<BbContent[]> {
    try {
      const rows = await this.paginate<BbContent>(expand('contentsInteractive', { courseId }), {
        limit: opts.limit ?? 100,
        query: { '@view': 'Summary' },
      });
      return rows.map((c) => ({ ...c, _courseId: courseId, _depth: 0 }));
    } catch (err) {
      note('interactive', err);
      return [];
    }
  }

  async getContent(courseId: string, contentId: string): Promise<BbContent> {
    const c = await this.http.json<BbContent>({
      path: expand('content', { courseId, contentId }),
    });
    return { ...c, _courseId: courseId };
  }

  async listChildren(courseId: string, contentId: string, opts: ListOptions = {}): Promise<BbContent[]> {
    const rows = await this.paginate<BbContent>(
      expand('contentChildren', { courseId, contentId }),
      {
        limit: opts.limit ?? 200,
        offset: opts.offset,
        query: { '@view': 'Summary', expand: 'gradebookCategory' },
      },
    );
    return rows.map((c) => ({ ...c, _courseId: courseId }));
  }

  /**
   * Depth-first walk of a course's content tree.
   *
   * There is no reliable recursive-listing endpoint, so we walk it. Folders and
   * lessons are the only containers; `hasChildren` is absent on some tenants, so
   * we fall back to inspecting the handler's `contentDetail` for `isFolder`.
   */
  async walkContents(
    courseId: string,
    opts: { maxDepth?: number; maxNodes?: number; rootId?: string; includeInteractive?: boolean } = {},
  ): Promise<BbContent[]> {
    const maxDepth = opts.maxDepth ?? 6;
    const maxNodes = opts.maxNodes ?? 600;
    const out: BbContent[] = [];
    const seen = new Set<string>();

    const visit = async (nodes: BbContent[], depth: number, prefix: string): Promise<void> => {
      for (const node of nodes) {
        if (out.length >= maxNodes) { note('content tree', 'NODE_LIMIT'); return; }
        if (seen.has(node.id)) continue; // Course links can create cycles.
        seen.add(node.id);

        const label = node.title ?? node.id;
        const path = prefix ? `${prefix} / ${label}` : label;
        out.push({ ...node, _courseId: courseId, _path: path, _depth: depth });

        if (isContainer(node) && depth === maxDepth) note('content tree', 'DEPTH_LIMIT');
        if (isContainer(node) && depth < maxDepth) {
          try {
            const children = await this.listChildren(courseId, node.id, { limit: 200 });
            await visit(children, depth + 1, path);
          } catch (err) {
            // A single unreadable folder must not abort the whole walk.
            note('folder', err);
          }
        }
      }
    };

    if (opts.rootId) {
      await visit(await this.listChildren(courseId, opts.rootId, { limit: 200 }), 0, '');
      return out;
    }

    await visit(await this.listTopLevelContents(courseId, { limit: 200 }), 0, '');

    // Discussions and journals hang off a separate root; include them unless
    // the caller explicitly narrowed to a subtree.
    if (opts.includeInteractive !== false) {
      const interactive = await this.listInteractiveContents(courseId, { limit: 100 });
      if (interactive.length > 0) await visit(interactive, 0, 'Discussions & activities');
    }
    return out;
  }

  async listAttachments(courseId: string, contentId: string): Promise<BbAttachment[]> {
    return this.paginate<BbAttachment>(
      expand('contentAttachments', { courseId, contentId }),
      { limit: 100 },
    );
  }

  /** Marks a reviewable content item as reviewed. Requires writes enabled. */
  async markReviewed(courseId: string, contentId: string, reviewed = true): Promise<void> {
    await this.http.request({
      method: 'PATCH',
      path: expand('contentState', { courseId, contentId }),
      body: { reviewed },
      headers: { 'Content-Type': 'application/json;charset=UTF-8' },
    });
  }

  // ── gradebook ───────────────────────────────────────────────────────────

  async listGradeColumns(courseId: string, opts: ListOptions = {}): Promise<BbGradeColumn[]> {
    return this.paginate<BbGradeColumn>(expand('gradeColumns', { courseId }), {
      limit: opts.limit ?? 200,
      offset: opts.offset,
      query: {
        isExcludedFromCourseUserActivity: true,
        expand: 'associatedRubrics,collectExternalSubmissions',
        includeInvisible: false,
      },
    });
  }

  async getGradeColumn(courseId: string, columnId: string): Promise<BbGradeColumn> {
    return this.http.json<BbGradeColumn>({ path: expand('gradeColumn', { courseId, columnId }) });
  }

  /** The course's calculated final-grade column, when the tenant exposes one. */
  async getFinalGradeColumn(courseId: string): Promise<BbGradeColumn | null> {
    const res = await this.http.request({
      path: expand('finalGrade', { courseId }),
      allowNotFound: true,
      retries: 0,
    });
    if (res.status === 404) return null;
    return (await res.body.json()) as BbGradeColumn;
  }

  /**
   * Grades for one column. This is the reliable read: the course-wide
   * `gradebook/grades` list omits score fields on some tenants, whereas the
   * per-column endpoint returns `effectiveScore`/`displayGrade`/`status`.
   */
  async getColumnGrades(courseId: string, columnId: string, userId?: string): Promise<BbGrade[]> {
    const uid = userId ?? (await this.selfId());
    // A missing route is ambiguous. Only a successful empty page is evidence
    // that no record was returned, especially before preparing an action.
    const grades = await this.paginate<BbGrade>(expand('columnGrades', { courseId, columnId }), {
      limit: 100,
      query: { userId: uid, expand: 'lastFeedbackAuthor,lastInstructorNotesAuthor' },
    });
    return ownGrades(grades, uid, courseId, columnId);
  }

  /** Course-wide grade list for a user, with columns expanded. */
  async listGrades(courseId: string, userId?: string, opts: ListOptions = {}): Promise<BbGrade[]> {
    const uid = userId ?? (await this.selfId());
    return ownGrades(await this.paginate<BbGrade>(expand('grades', { courseId }), {
      limit: opts.limit ?? 200,
      query: {
        userId: uid,
        expand: 'lastAttempt,attemptsLeft,submissionStatus,hasAttemptOrGradeFeedback,column',
        sort: 'column.position(asc)',
      },
    }), uid, courseId);
  }

  /** All grading schemas defined in a course. */
  async listGradeSchemas(courseId: string): Promise<BbGradeSchema[]> {
    return this.paginate<BbGradeSchema>(expand('gradeSchemas', { courseId }), { limit: 100 });
  }

  async getGradeSchema(courseId: string, schemaId: string): Promise<BbGradeSchema> {
    return this.http.json<BbGradeSchema>({ path: expand('gradeSchema', { courseId, schemaId }) });
  }

  /**
   * Due-date / time-limit exceptions granted to a student (extensions).
   *
   * Keyed by *membership* id, not user id. Take it from the course roster or
   * the membership record in `listCourses`.
   */
  async listDueDateExceptions(courseId: string, membershipId: string): Promise<unknown[]> {
      return await this.paginate(
        expand('gradebookExceptions', { courseId, membershipId }),
        { limit: 100 },
      );

  }



  // ── notifications and read state ────────────────────────────────────────

  /** Clears the "new grade" badge on a grade. */
  async markGradeSeen(courseId: string, columnId: string, gradeId: string): Promise<void> {
    await this.http.request({
      method: 'DELETE',
      path: expand('unreadGradeIndicator', { courseId, columnId, gradeId }),
      allowNotFound: true,
    });
  }

  /** Dismisses one course notification. */
  async dismissNotification(courseId: string, notificationId: string): Promise<void> {
    await this.http.request({
      method: 'DELETE',
      path: expand('courseNotification', { courseId, notificationId }),
      allowNotFound: true,
    });
  }

  /** Marks a conversation message read. */
  async markMessageRead(
    courseId: string,
    conversationId: string,
    messageId: string,
    read = true,
  ): Promise<unknown> {
    return this.http.json({
      method: 'PATCH',
      path: expand('conversationMessage', { courseId, conversationId, messageId }),
      body: { isRead: read },
      headers: { 'Content-Type': 'application/json;charset=UTF-8' },
    });
  }

  /** Per-user read and post counts for a forum. */
  async getForumUserCounts(courseId: string, forumId: string): Promise<unknown> {
    return this.http.json({ path: expand('forumUserCounts', { courseId, forumId }) });
  }

  /** Whether a forum permits anonymous posting. */
  async getForumAnonymity(courseId: string, forumId: string): Promise<unknown> {
    return this.http.json({ path: expand('forumAnonymous', { courseId, forumId }) });
  }

  /** One calendar entry by id. */
  async getCalendarEntry(courseId: string, entryId: string): Promise<BbCalendarItem> {
    return this.http.json<BbCalendarItem>({ path: expand('calendarEntry', { courseId, entryId }) });
  }

  /** Cloud storage providers connected to the account. */
  async listCloudStorages(): Promise<unknown> {
    return this.http.json({ path: expand('cloudStorages') });
  }

  /** Whether video capture is available on the instance. */
  async getVideoIntegration(): Promise<unknown> {
    return this.http.json({ path: expand('videoIntegration') });
  }

  // ── assessments ─────────────────────────────────────────────────────────

  /**
   * Graded questions for an assessment attempt: the points awarded per
   * question plus the nested question and the student's answer.
   *
   * This is the better of the two answer endpoints. The expand list mirrors
   * what the Ultra review screen requests, without which `question` comes back
   * as a bare id.
   */
  async listAttemptAnswerGrades(courseId: string, attemptId: string): Promise<BbAnswerGrade[]> {
    return this.paginate<BbAnswerGrade>(expand('attemptAnswerGrades', { courseId, attemptId }), {
      limit: 200,
      query: {
        expand:
          'questionAttempt.question,questionAttempt.question.usageCount,questionAttempt.question.sourceInfo,questionAttempt.answerCorrectness',
      },
    });
  }

  /**
   * Per-question records for an attempt, including each question and its
   * options.
   *
   * Reads the attempt with `expand=toolAttemptDetail`, because that is the only
   * request that returns the questions themselves. The dedicated
   * `assessment/answers` endpoint returns bare answer records with no
   * `question` and no `questionType`, and no `expand` value changes that, so
   * resolving "option 3" against a question is impossible from it. It is kept
   * as a fallback for tenants shaped differently.
   */
  async listAttemptAnswers(courseId: string, attemptId: string): Promise<BbQuestionAttempt[]> {
    try {
      const attempt = await this.http.json<BbAttempt>({
        path: expand('attempt', { courseId, attemptId }),
        query: { expand: 'toolAttemptDetail' },
      });
      const detail = attempt?.toolAttemptDetail ?? {};
      for (const value of Object.values(detail)) {
        const qa = (value as { questionAttempts?: BbQuestionAttempt[] })?.questionAttempts;
        if (Array.isArray(qa) && qa.length > 0) return qa;
      }
    } catch (err) {
      note('assessment details', err);
    }

    return this.paginate<BbQuestionAttempt>(expand('attemptAnswers', { courseId, attemptId }), {
      limit: 200,
    });
  }

  /** Attempt history for one grade. */
  async listGradeAttempts(
    courseId: string,
    columnId: string,
    gradeId: string,
  ): Promise<BbGradeAttemptRow[]> {
    return this.paginate<BbGradeAttemptRow>(
      expand('gradeAttempts', { courseId, columnId, gradeId }),
      { limit: 100, query: { fields: 'id,status,attemptDate,exempt,overrideStatus' } },
    );
  }

  /**
   * Submission services on a column, such as originality reporting.
   * Worth checking before submitting, since it says whether the work will be
   * run through plagiarism detection.
   */
  async getSubmissionServices(courseId: string, columnId: string): Promise<BbSubmissionService[]> {
    const res = await this.http.json<{ submissionServices?: BbSubmissionService[] }>({
      path: expand('submissionServices', { courseId, columnId }),
    });
    if (!Array.isArray(res?.submissionServices)) throw new BlackboardError('UPSTREAM','Submission services unavailable.');
    return res.submissionServices;
  }


  /**
   * Answers one question of an in-progress assessment attempt.
   *
   * `answerId` is the answer-record id from `listAttemptAnswers`, not the
   * question id. `givenAnswer` is shaped by the question type: a
   * `multipleanswer` question takes an array of booleans aligned by index with
   * `question.answers`, while free text takes a string.
   *
   * Only the minimal body is sent. The web UI echoes the entire question object
   * back on every keystroke; the server does not require it.
   */
  async saveQuizAnswer(
    courseId: string,
    attemptId: string,
    answerId: string,
    opts: { questionType: string; givenAnswer: unknown },
  ): Promise<BbQuestionAttempt> {
    return this.http.json<BbQuestionAttempt>({
      method: 'PATCH',
      path: expand('attemptAnswer', { courseId, attemptId, answerId }),
      body: { questionType: opts.questionType, givenAnswer: opts.givenAnswer },
      headers: { 'Content-Type': 'application/json;charset=UTF-8' },
    });
  }

  /**
   * Answers the question a user actually asks: has this been submitted?
   *
   * Getting this right needs care, because the obvious reads all mislead:
   *
   *  - `listColumnAttempts` is the instructor view. A student role receives an
   *    empty page rather than a 403, so an empty list is indistinguishable from
   *    "not submitted" and must never be presented as such.
   *  - `listGrades().status` reports `NEEDS_GRADING` on columns with no
   *    submission at all, so it is not a discriminator on its own.
   *  - `getColumnGrades` throws NOT_FOUND when no grade record exists yet,
   *    which *is* meaningful: no record means no attempt.
   *  - An attempt id is not a submission either. A saved draft is an attempt
   *    (see `readAttempts`), so "has an attempt id" reported unsent drafts
   *    as submitted.
   *
   * So the authority is the attempts the grade record points at, read for
   * their own status, with a missing record treated as "not submitted".
   */
  async getSubmissionStatus(
    courseId: string,
    columnId: string,
    userId?: string,
  ): Promise<{
    submitted: boolean | null;
    /** A draft is saved. With `submitted`, it is newer than the submission. */
    draft?: boolean;
    attemptId?: string;
    status?: string;
    submittedAt?: string;
    late?: boolean;
    attemptCount?: number;
  }> {
    let grades: BbGrade[];
    try {
      grades = await this.getColumnGrades(courseId, columnId, userId);
    } catch (err) {
      const code = err instanceof BlackboardError ? err.code : '';
      if (code === 'NOT_FOUND') {
        note('submission grades', err);
        return { submitted: null, status: 'GRADE_LOOKUP_UNAVAILABLE' };
      }
      throw err;
    }

    const grade = grades[0];
    if (!grade) return { submitted: false };

    const ids = attemptIds(grade);
    if (ids.length === 0) {
      if (grade.submissionStatus?.status === 'SUBMITTED') return {submitted: null, status: 'REPORTED_SUBMITTED'};
      return { submitted: false, status: grade.status ?? undefined };
    }

    const { handedIn, draft, unreadable } = await this.readAttempts(courseId, grade);
    if (handedIn.length === 0 && unreadable === 0 && draft) {
      return { submitted: false, draft: true, attemptId: draft.id, status: draft.status };
    }

    // A reference alone cannot prove submission.
    const attempt = handedIn[0];
    if (!attempt) return { submitted: null, status: 'UNVERIFIED', draft: !!draft, attemptId: ids[0] };
    const attemptId = attempt?.id ?? ids.find((id) => id !== draft?.id) ?? ids[0];

    let attemptCount: number | undefined;
    if (grade.id) {
      const rows = await this.listGradeAttempts(courseId, columnId, grade.id).catch(err => { note('attempt count',err); return []; });
      if (rows.length > 0) attemptCount = rows.length;
    }

    return {
      submitted: true,
      draft: draft ? true : undefined,
      attemptId,
      status: attempt?.status ?? grade.status ?? undefined,
      submittedAt: attempt?.attemptReceipt?.submissionDate ?? attempt?.attemptDate ?? undefined,
      late: attempt?.attemptReceipt?.lateSubmission,
      attemptCount,
    };
  }

  /**
   * Reads the attempts a grade record points at, separating work the student
   * handed in from a saved draft.
   *
   * The grade record cannot answer this by itself, which is why every attempt
   * is read. Measured on a real gradebook: a saved draft is an attempt like any
   * other, with an id on the record; the record's `submissionStatus` reads
   * `DRAFT_SAVED_STUDENT` even when an *earlier* attempt was submitted; and a
   * record can be GRADED when its only attempt is an unsent draft. The
   * attempts' own statuses were right in every case. There are rarely more
   * than two.
   */
  async readAttempts(
    courseId: string,
    grade: BbGrade,
  ): Promise<{ handedIn: BbAttempt[]; draft?: BbAttempt; unreadable: number }> {
    const handedIn: BbAttempt[] = [];
    let draft: BbAttempt | undefined;
    let unreadable = 0;
    for (const id of attemptIds(grade)) {
      try {
        const attempt = await this.getAttempt(courseId, id);
        if (attempt?.id !== id || (attempt.courseId && attempt.courseId !== courseId) ||
            (grade.userId && attempt.userId && attempt.userId !== grade.userId) ||
            (attempt.gradeId && grade.id && attempt.gradeId !== grade.id)) unreadable++;
        else if (isDraftAttempt(attempt)) draft = attempt;
        else if (attempt.attemptReceipt?.receiptId || /^(NEEDS_GRADING|GRADED|COMPLETED|SUBMITTED)$/.test(attempt.status ?? '')) handedIn.push(attempt);
        else unreadable++;
      } catch {
        unreadable += 1;
      }
    }
    return { handedIn, draft, unreadable };
  }

  // ── submission (writes) ─────────────────────────────────────────────────

  /**
   * Creates, or returns, the in-progress draft attempt for a gradebook column.
   *
   * Blackboard treats submitting as two steps: an attempt in `IN_PROGRESS`
   * holds the draft, and a later status change to `NEEDS_GRADING` submits it.
   * Calling this when a draft already exists returns that same attempt rather
   * than creating a duplicate, so it is safe to call more than once.
   *
   * `scoreProviderHandle` is read off the column rather than hardcoded: it
   * varies by assignment type, and sending the wrong one is rejected.
   */
  async createDraftAttempt(courseId: string, columnId: string): Promise<BbAttempt> {
    const column = await this.getGradeColumn(courseId, columnId);
    const handle = column.scoreProviderHandle ?? 'resource/x-bb-assessment';

    return this.http.json<BbAttempt>({
      method: 'POST',
      path: expand('columnAttempts', { courseId, columnId }),
      body: {
        stagedAttemptGrades: [],
        scoreProviderHandle: {
          name: handle,
          iconClass: 'test',
          contentHandlers: ['resource/x-bb-asmt-test-link'],
          needsGradingIcon: 'grades',
          needsReconcilingIcon: 'grades',
        },
        status: 'IN_PROGRESS',
        toolAttemptDetail: { [handle]: { type: 'Test' } },
      },
      headers: { 'Content-Type': 'application/json;charset=UTF-8' },
    });
  }

  /**
   * Writes text onto an attempt, either saving a draft or submitting it.
   *
   * `submit: false` leaves the attempt `IN_PROGRESS` and is reversible.
   * `submit: true` moves it to `NEEDS_GRADING`, which is what an instructor
   * sees as a submission, and is **not** reversible by this API.
   *
   * The Academic adapter verifies each staged file against the draft before submission.
   */
  async writeAttempt(
    courseId: string,
    attemptId: string,
    opts: { text: string; submit: boolean; scoreProviderHandle?: string; files?: BbAttemptFile[] },
  ): Promise<BbAttempt> {
    const handle = opts.scoreProviderHandle ?? 'resource/x-bb-assessment';
    return this.http.json<BbAttempt>({
      method: 'PATCH',
      path: expand('attempt', { courseId, attemptId }),
      query: {
        saveBeforeSubmitAndPost: opts.submit,
        expand: 'toolAttemptDetail,attemptReceipt.lateSubmission',
      },
      body: {
        status: opts.submit ? 'NEEDS_GRADING' : 'IN_PROGRESS',
        toolAttemptDetail: { [handle]: { type: 'Test', scoreProviderHandle: handle } },
        studentSubmission: { rawText: opts.text },
        studentSubmissionFiles: opts.files ?? [],
      },
      headers: { 'Content-Type': 'application/json' },
    });
  }


  /**
   * Submits an assessment attempt whose answers were already saved per
   * question.
   *
   * Distinct from `writeAttempt` because the contract differs: the query is
   * `autoSubmitted=false` rather than `saveBeforeSubmitAndPost=true`, and
   * `studentSubmission` is explicitly `null`, since the work lives in the
   * per-question answer records rather than in a text body.
   *
   * An auto-graded assessment comes back as `COMPLETED` with a score already
   * populated, so this is irreversible and immediately consequential.
   */
  async submitAssessmentAttempt(
    courseId: string,
    attemptId: string,
    opts: { scoreProviderHandle?: string } = {},
  ): Promise<BbAttempt> {
    const handle = opts.scoreProviderHandle ?? 'resource/x-bb-assessment';
    return this.http.json<BbAttempt>({
      method: 'PATCH',
      path: expand('attempt', { courseId, attemptId }),
      query: { autoSubmitted: false, expand: 'attemptReceipt.lateSubmission' },
      body: {
        toolAttemptDetail: { [handle]: { type: 'Test' } },
        status: 'NEEDS_GRADING',
        studentSubmission: null,
      },
      headers: { 'Content-Type': 'application/json;charset=UTF-8' },
    });
  }

  async getAttempt(courseId: string, attemptId: string): Promise<BbAttempt> {
    const result = await this.http.json<BbAttempt>({ path: expand('attempt', { courseId, attemptId }) });
    if (result?.id !== attemptId || (result.courseId && result.courseId !== courseId) ||
        (result.userId && result.userId !== await this.selfId()))
      throw new BlackboardError('FORBIDDEN','Attempt identity mismatch.');
    return result;
  }

  /**
   * Attempts on a gradebook column for one grade record.
   *
   * Two things make this endpoint easy to get wrong, and getting it wrong means
   * reporting submitted work as missing:
   *
   *  1. It needs `gradeId`. Without it the response carries no attempts at all.
   *  2. It does not use the usual `results` envelope. Attempts arrive under
   *     `lookup[gradeId]`, with no `paging`, so a generic paginator sees an
   *     empty body and yields `[]`.
   *
   * `gradeId` is resolved from the grade record when not supplied.
   */
  async listColumnAttempts(
    courseId: string,
    columnId: string,
    opts: ListOptions & { gradeId?: string; userId?: string } = {},
  ): Promise<BbAttempt[]> {
    let gradeId = opts.gradeId;
    if (!gradeId) {
      const grades = await this.getColumnGrades(courseId, columnId, opts.userId);
      gradeId = grades[0]?.id;
    }
    if (!gradeId) return [];

    const res = await this.http.json<{
      lookup?: Record<string, BbAttempt[]>;
      results?: BbAttempt[];
    }>({
      path: expand('columnAttempts', { courseId, columnId }),
      query: { gradeId },
    });

    // Prefer the lookup bucket; fall back to `results` for tenants that use it.
    const rows = res?.lookup?.[gradeId] ?? res?.results;
    if (!Array.isArray(rows)) throw new BlackboardError('UPSTREAM','Attempt lookup unavailable.');
    return rows;
  }

  /** Files submitted with an attempt. */
  async listAttemptFiles(courseId: string, columnId: string, attemptId: string): Promise<BbAttemptFile[]> {
    return this.paginate<BbAttemptFile>(
      expand('attemptFiles', { courseId, columnId, attemptId }),
      { limit: 100 },
    );
  }

  attemptFileDownloadPath(courseId: string, columnId: string, attemptId: string, fileId: string): string {
    return expand('attemptFileDownload', { courseId, columnId, attemptId, fileId });
  }

  attachmentDownloadPath(courseId: string, contentId: string, attachmentId: string): string {
    return expand('contentAttachmentDownload', { courseId, contentId, attachmentId });
  }

  // ── announcements ───────────────────────────────────────────────────────

  async listCourseAnnouncements(courseId: string, opts: ListOptions = {}): Promise<BbAnnouncement[]> {
    const rows = await this.paginate<BbAnnouncement>(
      expand('courseAnnouncements', { courseId }),
      {
        limit: opts.limit ?? 25,
        offset: opts.offset,
        query: { sort: 'startDateRestriction(desc)' },
      },
    );
    const name = await this.courseName(courseId);
    return rows.map((a) => ({ ...a, courseId, _courseName: name }));
  }

  // ── calendar & deadlines ────────────────────────────────────────────────

  async listCalendarItems(opts: { since: string; until: string; courseId?: string } & ListOptions): Promise<BbCalendarItem[]> {
    const path = opts.courseId
      ? expand('courseCalendarItems', { courseId: opts.courseId })
      : expand('calendarItems');
    return this.paginate<BbCalendarItem>(path, {
      limit: opts.limit ?? 200,
      query: { since: opts.since, until: opts.until },
    });
  }

  /**
   * The Ultra to-do widget: overdue, due today, and upcoming.
   * Buckets are flattened with `_bucket` set so callers can group them again.
   *
   * The endpoint rejects a since..until span over 16 days with HTTP 400 ("The
   * time span between since and until exceeds the maximum"), measured on two
   * unrelated tenants, and bb_todo's default window is 44 days, so it failed
   * on every call. Wider windows are split into 16-day requests and merged;
   * an item on a boundary arrives twice and is kept once.
   */
  async listTodo(opts: { since: string; until: string; annotateSubmissions?: boolean; onGap?: (code:string) => void }): Promise<BbTodoItem[]> {
    const from = Date.parse(opts.since);
    const to = Date.parse(opts.until);
    if (!Number.isFinite(from) || !Number.isFinite(to) || from >= to || to-from>35*TODO_MAX_SPAN_MS)
      throw new BlackboardError('BAD_INPUT','Invalid or oversized date range.');
    const windows: Array<{ since: string; until: string }> = [];
    for (let start = from; start < to; start += TODO_MAX_SPAN_MS) {
      const end = Math.min(start + TODO_MAX_SPAN_MS, to);
      windows.push({ since: new Date(start).toISOString(), until: new Date(end).toISOString() });
    }
    const settled = await Promise.allSettled(windows.map(async w => {
      const page = await this.http.json<BbTodoResponse>({ path: expand('todoItems'), query: w });
      const lists = [page?.overdueItems, page?.dueTodayItems, page?.futureDueItems];
      if (!lists.some(Array.isArray) || lists.some(x => x !== undefined && !Array.isArray(x)))
        throw new BlackboardError('UPSTREAM', 'Missing to-do buckets.');
      return page;
    }));
    const pages = settled.flatMap((result,index) => {
      if (result.status==='fulfilled') return [result.value];
      const code=toBlackboardError(result.reason).code;
      if (opts.onGap) opts.onGap(code);
      else note('deadline window '+windows[index]!.since,code);
      return [];
    });
    if (!pages.length && settled[0]?.status==='rejected') throw settled[0].reason;

    const seen = new Set<string>();
    const tag = (rows: BbTodoItem[] | undefined, bucket: BbTodoItem['_bucket']): BbTodoItem[] =>
      (rows ?? [])
        .filter((r) => {
          const key = JSON.stringify([r.column?.courseId, r.column?.id ?? r.title, r.dueDate]);
          if (seen.has(key)) return false;
          seen.add(key);
          return true;
        })
        .map((r) => ({
          ...r,
          _bucket: bucket,
          _courseId: r.column?.courseId,
        }));
    const items = [
      ...pages.flatMap((p) => tag(p?.overdueItems, 'overdue')),
      ...pages.flatMap((p) => tag(p?.dueTodayItems, 'dueToday')),
      ...pages.flatMap((p) => tag(p?.futureDueItems, 'upcoming')),
    ];
    // Daily summary already reads the same gradebook rows for all courses.
    return opts.annotateSubmissions === false ? items : this.annotateSubmissions(items);
  }

  /**
   * Splits past-due items that already carry a student submission out of the
   * overdue/due-today buckets into `submitted`.
   *
   * The to-do endpoint only reports due dates, so "overdue" conflates "not done"
   * with "done, not graded". One batch fan-out finds the grade records for
   * every affected course; if it fails the buckets are left untouched.
   *
   * A record's attempt ids are not proof of a submission, because a saved
   * draft is an attempt too (see `readAttempts`). So the attempts behind each
   * listed item are read, and an item moves only when one was really handed
   * in. Hiding work from Overdue needs that proof: an attempt that cannot be
   * read leaves the item where it is.
   */
  private async annotateSubmissions(items: BbTodoItem[]): Promise<BbTodoItem[]> {
    const byCourse = new Map<string, BbTodoItem[]>();
    for (const i of items) {
      if (i._bucket !== 'overdue' && i._bucket !== 'dueToday') continue;
      const courseId = i._courseId ?? i.column?.courseId;
      if (!courseId || !i.column?.id) continue;
      const list = byCourse.get(courseId) ?? [];
      list.push(i);
      byCourse.set(courseId, list);
    }
    if (byCourse.size === 0) return items;

    const courseIds = [...byCourse.keys()];
    let responses: Array<BatchResult<Paged<BbGrade>>> = [];
    try {
      const userId = await this.selfId();
      responses = await this.batch<Paged<BbGrade>>(
        courseIds.map((courseId) => ({
          method: 'GET' as const,
          relativeUrl: `v1/courses/${courseId}/gradebook/grades?userId=${userId}&limit=100&expand=column`,
        })),
      );
    } catch (err) {
      note('submissions', err);
      return items;
    }

    const checks: Array<Promise<string | undefined>> = [];
    responses.forEach((res, idx) => {
      const courseId = courseIds[idx];
      if (!courseId) return;
      const status = res.status ?? res.code ?? 200;
      if (status >= 300 || !Array.isArray(res.body?.results)) {
        note('submission grades', 'HTTP_'+status); return;
      }
      if (res.body.paging?.nextPage) note('submission grades','LIMIT');
      const listed = new Set((byCourse.get(courseId) ?? []).map((i) => i.column?.id));
      for (const g of res.body?.results ?? []) {
        const columnId = g.columnId ?? g.column?.id;
        if ((g.courseId && g.courseId !== courseId) || (g.userId && g.userId !== this.http.session.user?.id)) continue;
        if (!columnId || !listed.has(columnId) || attemptIds(g).length === 0) continue;
        checks.push(
          this.readAttempts(courseId, g).then(r => {
            if (r.unreadable) note('submission attempts', 'UNVERIFIED');
            return r.handedIn.length ? JSON.stringify([courseId,columnId]) : undefined;
          }),
        );
      }
    });
    const submitted = new Set((await Promise.all(checks)).filter((id): id is string => Boolean(id)));

    return items.map(i => {
      const key=JSON.stringify([i._courseId??i.column?.courseId,i.column?.id]);
      return (i._bucket==='overdue'||i._bucket==='dueToday') && submitted.has(key) ? {...i,_bucket:'submitted' as const}:i;
    });
  }

  // ── messages ────────────────────────────────────────────────────────────

  async listConversations(courseId: string, opts: ListOptions = {}): Promise<BbConversation[]> {
    return this.paginate<BbConversation>(expand('conversations', { courseId }), opts);
  }

  async listConversationMessages(courseId: string, conversationId: string, opts: ListOptions = {}): Promise<BbConversationMessage[]> {
    return this.paginate<BbConversationMessage>(
      expand('conversationMessages', { courseId, conversationId }),
      opts,
    );
  }

  /** Unread conversation counts for every course at once. */
  async conversationCounts(): Promise<unknown> {
    return this.http.json({ path: expand('conversationCounts') });
  }

  async messagesSummary(): Promise<unknown> {
    return this.http.json({ path: expand('messagesSummary') });
  }

  // ── discussions ─────────────────────────────────────────────────────────

  async listForumMessages(courseId: string, forumId: string, opts: ListOptions = {}): Promise<BbForumMessage[]> {
    return this.paginate<BbForumMessage>(expand('forumMessages', { courseId, forumId }), opts);
  }

  async listForumReplies(courseId: string, forumId: string, messageId: string, opts: ListOptions = {}): Promise<BbForumMessage[]> {
    return this.paginate<BbForumMessage>(
      expand('forumMessageReplies', { courseId, forumId, messageId }),
      opts,
    );
  }

  // ── attendance ──────────────────────────────────────────────────────────

  async listAttendance(courseId: string, opts: ListOptions = {}): Promise<BbAttendanceRecord[]> {
    const rows = await this.paginate<BbAttendanceRecord>(expand('attendanceRecords', { courseId }), opts);
    const id = await this.selfId();
    return rows.filter(row => (!row.courseId || row.courseId === courseId) && (!row.userId || row.userId === id));
  }

  // ── activity stream ─────────────────────────────────────────────────────

  async getStream(opts: { forOverview?: boolean; flushCache?: boolean } = {}): Promise<BbStreamResponse> {
    return this.http.json<BbStreamResponse>({
      method: 'POST',
      path: expand('stream'),
      body: {
        providers: {},
        forOverview: opts.forOverview ?? false,
        retrieveOnly: true,
        flushCache: opts.flushCache ?? false,
      },
      headers: { 'Content-Type': 'application/json;charset=UTF-8' },
      forceAllowWrite: true, // A POST that only reads the stream.
    });
  }
}

// ── helpers ───────────────────────────────────────────────────────────────

const ROLE_NAMES: Record<string, string> = {
  S: 'Student',
  P: 'Instructor',
  T: 'Teaching assistant',
  G: 'Grader',
  B: 'Course builder',
  U: 'Guest',
};

/**
 * A readable role for a course membership.
 *
 * On Ultra, `courseRole.courseName` is a localisation key object, not text, so
 * printing it gave "[object Object]" in every roster and course list. Use the
 * name when it really is a string, otherwise the single-letter role code.
 */
export function roleLabel(membership: Pick<BbMembership, 'role' | 'courseRole'>): string {
  const named = membership.courseRole?.courseName;
  if (typeof named === 'string' && named.trim()) return named.trim();
  const code = membership.courseRole?.identifier ?? membership.role ?? '';
  return ROLE_NAMES[code] ?? code;
}

export function displayName(user: BbUser): string {
  const preferred = user.preferredDisplayName?.trim();

  // Some tenants ship the display-name *template* rather than a rendered value,
  // so this field arrives as the literal token "GIVEN_NAME". Treat an all-caps
  // underscore token as unset; a real name is never shaped like that, and the
  // given/family fields are populated in exactly these cases.
  const isUnresolvedTemplate = !!preferred && /^[A-Z][A-Z_]*$/.test(preferred);

  if (preferred && !isUnresolvedTemplate) return preferred;

  const parts = [user.givenName, user.familyName].filter(Boolean);
  if (parts.length) return parts.join(' ');
  return preferred ?? user.userName ?? user.id;
}

/** The widest since..until span the to-do endpoint accepts (16 days). */
const TODO_MAX_SPAN_MS = 16 * 86_400_000;

/** The distinct attempts a grade record points at, latest first. */
export function attemptIds(grade: BbGrade): string[] {
  const ids = [grade.lastAttemptId, grade.firstAttemptId, grade.highestAttemptId, grade.lowestAttemptId];
  return [...new Set(ids.filter((id): id is string => Boolean(id)))];
}

/** A saved, unsent draft. Other statuses still require positive submission evidence. */
export function isDraftAttempt(attempt: Pick<BbAttempt, 'status'>): boolean {
  return attempt.status === 'IN_PROGRESS';
}

/** The `offset` a paging link asks for, or undefined when it carries none. */
function offsetOf(link: string): number | undefined {
  const raw = new URL(link, 'https://placeholder.invalid').searchParams.get('offset');
  if (raw === null) return undefined;
  const n = Number(raw);
  return Number.isFinite(n) ? n : undefined;
}

export function courseLabel(course: BbCourse | undefined): string {
  if (!course) return 'Unknown course';
  return course.displayName ?? course.name ?? course.courseId ?? course.id;
}

/** Handlers whose `contentDetail` marks them as containers of other items. */
export function isContainer(node: BbContent): boolean {
  if (node.hasChildren === true) return true;
  if (node.hasChildren === false) return false;
  const detail = node.contentHandler ? node.contentDetail?.[node.contentHandler] : undefined;
  if (detail && (detail.isFolder === true || detail.isLesson === true)) return true;
  return (
    node.contentHandler === 'resource/x-bb-folder' ||
    node.contentHandler === 'resource/x-bb-lesson'
  );
}

/** Pulls the file record out of a `resource/x-bb-file` content item. */
export function fileDetailOf(node: BbContent): BbFileDetail | null {
  const detail = node.contentHandler ? node.contentDetail?.[node.contentHandler] : undefined;
  const file = detail?.file as BbFileDetail | undefined;
  return file ?? null;
}
