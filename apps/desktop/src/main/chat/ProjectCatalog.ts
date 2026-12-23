import {
  listProjectsResponseSchema,
  projectResourceSchema,
  toWebProject,
  type WebProject,
  type WebProjectsState,
} from '@shared/webProjects';

/** The few calls the catalog makes; AuthenticatedApiClient satisfies it. */
export interface ProjectApi {
  get: (path: string, config?: { params?: Record<string, unknown> }) => Promise<unknown>;
  post: (path: string, body?: unknown) => Promise<unknown>;
  delete: (path: string) => Promise<unknown>;
}

export interface ProjectCatalogDeps {
  /** The signed-in account's API client, or null while signed out. */
  api: () => ProjectApi | null;
  /** The signed-in account's session scope, or null while signed out. */
  scopeKey: () => string | null;
  /** Pushes the whole state to every window. */
  publish: (state: WebProjectsState) => void;
  logger: { warn: (line: string) => void };
}

const PAGE_LIMIT = 100;
/** A runaway cursor must not page forever; 50 pages is 5,000 projects. */
const MAX_PAGES = 50;

/**
 * Sent because the public create requires a description and the Desktop dialog asks only for a
 * name; it can be changed on the project's web page.
 */
export const DESKTOP_PROJECT_DESCRIPTION = 'Created in Bike4Mind Desktop.';

const encode = encodeURIComponent;

/**
 * The account's Bike4Mind projects (GET /api/v1/projects), for the Chat sidebar and for the
 * `project_id` a synced turn carries. One account at a time: a scope change drops the list, and a
 * reply that lands after one is discarded. Refreshed with each web sync pass, so it is as fresh as
 * the chats it groups. Membership comes from each project's `session_ids`, never from how a chat
 * was opened.
 */
export class ProjectCatalog {
  private state: WebProjectsState = { status: 'off' };
  private scope: string | null = null;
  private running: Promise<void> | null = null;
  private rerun = false;
  /** Bumped when the server acknowledges an add, remove or create; see load(). */
  private mutations = 0;

  constructor(private readonly deps: ProjectCatalogDeps) {}

  getState(): WebProjectsState {
    return this.state;
  }

  /** The project a notebook's turns go out with, if the last list put it in one. */
  projectIdForNotebook(notebookId: string): string | undefined {
    if (this.state.status !== 'ready') return undefined;
    return this.state.projects.find(project => project.sessionIds.includes(notebookId))?.id;
  }

  /** Called on every auth change: a new account starts from nothing, signed out is off. */
  syncScope(): void {
    const scope = this.deps.scopeKey();
    if (scope === this.scope) return;
    this.scope = scope;
    if (this.state.status !== 'off') this.set({ status: 'off' });
  }

  /** Lists every project again; coalesces with one already running. Never throws. */
  refresh(): Promise<void> {
    if (this.running) {
      this.rerun = true;
      return this.running;
    }
    this.running = (async () => {
      do {
        this.rerun = false;
        await this.load();
      } while (this.rerun);
    })().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  /** Creates a project, with `notebookId` in it when given. Throws when the server refuses. */
  async create(name: string, notebookId?: string): Promise<WebProject> {
    const { api, scope } = this.signedIn();
    const raw = await api.post('/api/v1/projects', {
      name,
      description: DESKTOP_PROJECT_DESCRIPTION,
      ...(notebookId ? { session_ids: [notebookId] } : {}),
    });
    const project = toWebProject(projectResourceSchema.parse(raw));
    this.merge(scope, project);
    return project;
  }

  /** Adds a notebook to a project. Throws when the server refuses. */
  async add(projectId: string, notebookId: string): Promise<void> {
    const { api, scope } = this.signedIn();
    const raw = await api.post(`/api/v1/projects/${encode(projectId)}/sessions`, { session_ids: [notebookId] });
    this.merge(scope, toWebProject(projectResourceSchema.parse(raw)));
  }

  /** Takes a notebook out of a project. Throws when the server refuses. */
  async remove(projectId: string, notebookId: string): Promise<void> {
    const { api, scope } = this.signedIn();
    await api.delete(`/api/v1/projects/${encode(projectId)}/sessions/${encode(notebookId)}`);
    this.mutations++;
    if (this.scope !== scope || this.state.status !== 'ready') return;
    this.set({
      status: 'ready',
      projects: this.state.projects.map(project =>
        project.id === projectId
          ? { ...project, sessionIds: project.sessionIds.filter(id => id !== notebookId) }
          : project
      ),
    });
  }

  private signedIn(): { api: ProjectApi; scope: string } {
    const api = this.deps.api();
    const scope = this.deps.scopeKey();
    if (!api || !scope) throw new Error('Not signed in.');
    return { api, scope };
  }

  /** Puts a project the server just returned into the list, replacing the stale copy. */
  private merge(scope: string, project: WebProject): void {
    this.mutations++;
    if (this.scope !== scope || this.state.status !== 'ready') return;
    const others = this.state.projects.filter(entry => entry.id !== project.id);
    this.set({ status: 'ready', projects: [...others, project] });
  }

  private async load(): Promise<void> {
    this.syncScope();
    const api = this.deps.api();
    const scope = this.scope;
    if (!api || !scope) return;
    const mutationsAtStart = this.mutations;
    // A refresh over a list already shown keeps showing it; only the first load says loading.
    if (this.state.status !== 'ready') this.set({ status: 'loading' });
    try {
      const projects: WebProject[] = [];
      let cursor: string | null = null;
      for (let page = 0; page < MAX_PAGES; page++) {
        const raw = await api.get('/api/v1/projects', {
          params: { limit: PAGE_LIMIT, ...(cursor ? { cursor } : {}) },
        });
        const parsed = listProjectsResponseSchema.parse(raw);
        projects.push(...parsed.data.map(toWebProject));
        cursor = parsed.next_cursor;
        if (!cursor) break;
      }
      if (this.deps.scopeKey() !== scope) return;
      // The server acknowledged a membership change while these pages were in flight, so they may
      // predate it; publishing them would undo it. Read the list again instead.
      if (this.mutations !== mutationsAtStart) {
        this.rerun = true;
        return;
      }
      this.set({ status: 'ready', projects });
    } catch (error: unknown) {
      this.deps.logger.warn(
        `PROJECTS: could not list projects: ${error instanceof Error ? error.message : String(error)}`
      );
      if (this.deps.scopeKey() !== scope) return;
      // A list already shown stays; a failed refresh behind it is not worth an error line.
      if (this.state.status !== 'ready') this.set({ status: 'error' });
    }
  }

  private set(state: WebProjectsState): void {
    this.state = state;
    this.deps.publish(state);
  }
}
