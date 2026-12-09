// One function per API call. The app uses nothing the public API does not offer.
import type {
  ApiToken, Bootstrap, ID, PropertyDef, PublicConfig, StoredTask, Task, TaskEvent, Template, User, View, Workspace,
} from '@shared/types';
import type {
  CreateTaskInput, DuplicateInput, MoveInput, PropertyInput, TemplateInput, UpdateTaskInput, ViewInput, ViewOut,
} from '@shared/ops';

export class ApiError extends Error {
  status: number;
  code: string;
  constructor(message: string, status: number, code: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

async function req<T>(method: string, path: string, body?: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`/api/v1${path}`, {
      method,
      headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      credentials: 'same-origin',
    });
  } catch {
    throw new ApiError('Could not reach the server. Check your connection.', 0, 'network');
  }
  const text = await res.text();
  let json: any = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  if (!res.ok) {
    throw new ApiError(json?.error?.message ?? `The server answered ${res.status}.`, res.status, json?.error?.code ?? 'error');
  }
  return json as T;
}

export interface TaskChange { task: Task; tasks: Task[]; removed?: ID[] }
export interface TaskDetail { task: Task; notes: string; children: Task[]; ancestors: Task[] }

export const api = {
  config: () => req<PublicConfig>('GET', '/config'),
  bootstrap: (today: string) => req<Bootstrap>('GET', `/bootstrap?today=${today}`),

  signInGoogle: (credential: string) => req<{ user: User }>('POST', '/auth/google', { credential }),
  signInDev: (email: string, name: string) => req<{ user: User }>('POST', '/auth/dev', { email, name }),
  signInLink: (token: string, email: string, name: string) => req<{ user: User }>('POST', '/auth/link', { token, email, name }),
  signOut: () => req<{ ok: true }>('POST', '/auth/logout', {}),

  updateMe: (patch: { name: string }) => req<{ me: User }>('PATCH', '/me', patch),
  updateWorkspace: (patch: Partial<Pick<Workspace, 'name' | 'timezone' | 'week_starts_on' | 'allowed_domains'>>) =>
    req<{ workspace: Workspace }>('PATCH', '/workspace', patch),

  createTask: (input: CreateTaskInput & { today?: string }) => req<TaskChange>('POST', '/tasks', input),
  getTask: (id: ID) => req<TaskDetail>('GET', `/tasks/${id}`),
  updateTask: (id: ID, patch: UpdateTaskInput & { today?: string }) =>
    req<TaskChange & { spawned: Task | null; next_due: string | null }>('PATCH', `/tasks/${id}`, patch),
  moveTask: (id: ID, input: MoveInput) => req<TaskChange>('POST', `/tasks/${id}/move`, input),
  duplicateTask: (id: ID, input: DuplicateInput = {}) => req<TaskChange>('POST', `/tasks/${id}/duplicate`, input),
  deleteTask: (id: ID) => req<{ removed: ID[] }>('DELETE', `/tasks/${id}`),
  restoreTask: (id: ID) => req<TaskChange>('POST', `/tasks/${id}/restore`, {}),
  purgeTask: (id: ID) => req<{ removed: ID[] }>('DELETE', `/tasks/${id}/purge`),
  trash: () => req<{ tasks: StoredTask[] }>('GET', '/trash'),
  events: (id: ID) => req<{ events: TaskEvent[] }>('GET', `/tasks/${id}/events`),
  comment: (id: ID, body: string) => req<{ event: TaskEvent; task: Task }>('POST', `/tasks/${id}/comments`, { body }),
  calendar: (id: ID) => req<{ url: string; task: Task; tasks: Task[] }>('POST', `/tasks/${id}/calendar`, {}),

  createProperty: (input: PropertyInput & { id?: ID }) => req<{ property: PropertyDef }>('POST', '/properties', input),
  updateProperty: (id: ID, input: PropertyInput) => req<{ property: PropertyDef; tasks: Task[] }>('PATCH', `/properties/${id}`, input),
  deleteProperty: (id: ID) => req<{ tasks: Task[] }>('DELETE', `/properties/${id}`),

  createView: (input: ViewInput) => req<{ view: ViewOut }>('POST', '/views', input),
  updateView: (id: ID, input: ViewInput) => req<{ view: ViewOut }>('PATCH', `/views/${id}`, input),
  duplicateView: (id: ID) => req<{ view: ViewOut }>('POST', `/views/${id}/duplicate`, {}),
  deleteView: (id: ID) => req<{ removed: ID[] }>('DELETE', `/views/${id}`),

  createTemplate: (input: TemplateInput) => req<{ template: Template }>('POST', '/templates', input),
  updateTemplate: (id: ID, input: TemplateInput) => req<{ template: Template }>('PATCH', `/templates/${id}`, input),
  deleteTemplate: (id: ID) => req<{ removed: ID[] }>('DELETE', `/templates/${id}`),

  tokens: () => req<{ tokens: ApiToken[] }>('GET', '/tokens'),
  createToken: (name: string, as?: string) => req<{ token: string; api_token: ApiToken }>('POST', '/tokens', { name, as }),
  revokeToken: (id: ID) => req<{ removed: ID[] }>('DELETE', `/tokens/${id}`),
  createAgent: (name: string) => req<{ agent: User; users: User[]; workspace: Workspace }>('POST', '/agents', { name }),
  renameAgent: (id: ID, name: string) => req<{ agent: User; users: User[]; workspace: Workspace }>('PATCH', `/agents/${id}`, { name }),

  clearSamples: () => req<{ cleared: { tasks: number; views: number; templates: number }; removed: ID[] }>('POST', '/samples/clear', {}),
};
