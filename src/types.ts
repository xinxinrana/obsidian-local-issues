export type ProjectStatus = 'active' | 'paused' | 'completed' | 'archived';
export type IssueStatus = 'open' | 'in-progress' | 'closed';
export type CloseReason = 'completed' | 'on-hold' | 'not-planned';
export interface Project {
  id: string; title: string; description: string; status: ProjectStatus; dueDate: string;
  createdAt: string; updatedAt: string; path: string; revision?: string;
}
export interface Issue {
  id: string; projectId: string; number: number; title: string; body: string; status: IssueStatus; closeReason?: CloseReason;
  labels: string[]; milestone: string; assignees: string[]; parent: string; dependencies: string[];
  dueDate: string; author: string; createdAt: string; updatedAt: string; path: string; revision?: string; previousPaths?: string[];
}
export interface TimelineEntry {
  id: string; issueId: string; kind: 'comment' | 'event'; body: string; author: string;
  createdAt: string; updatedAt: string; path: string; revision?: string; from?: IssueStatus; to?: IssueStatus;
}
export interface Snapshot { projects: Project[]; issues: Issue[]; timeline: TimelineEntry[]; warnings: string[]; }
export interface VaultAdapter {
  list(): Promise<string[]>;
  read(path: string): Promise<string>;
  write(path: string, content: string, expectedRaw?: string): Promise<void>;
  writeBinary(path: string, data: Uint8Array): Promise<void>;
  exists(path: string): Promise<boolean>;
  /** Moves a file or folder to the vault/system trash so a mistaken delete stays recoverable. */
  trash(path: string): Promise<void>;
  /** Moves a file or folder without overwriting an existing destination. */
  rename(path: string, destination: string): Promise<void>;
}
export type ProjectInput = Pick<Project, 'title'> & Partial<Pick<Project, 'description' | 'status' | 'dueDate'>>;
export interface PromotionInput extends ProjectInput {
  issueTitle?: string;
  issueBody?: string;
}
export type ProjectPatch = Partial<ProjectInput>;
export type IssueInput = Pick<Issue, 'title'> & Partial<Pick<Issue, 'body' | 'status' | 'closeReason' | 'labels' | 'milestone' | 'assignees' | 'parent' | 'dependencies' | 'dueDate' | 'author'>>;
export type IssuePatch = Partial<IssueInput> & { actor?: string };
export type Resolved = { kind: 'issue'; value: Issue } | { kind: 'project'; value: Project } | { kind: 'note'; path: string; body: string };
export interface IssueStore {
  snapshot(): Promise<Snapshot>;
  getProject(ref: string): Promise<Project>;
  getIssue(ref: string, project?: string): Promise<Issue>;
  createProject(input: ProjectInput): Promise<Project>;
  promoteIssue(source: Issue, input: PromotionInput, history: TimelineEntry[]): Promise<Project>;
  convertProject(source: Project, targetId: string, input: { title: string; body: string }, expectedHistory: string): Promise<Issue>;
  updateProject(ref: string, patch: ProjectPatch, expectedUpdatedAt?: string): Promise<Project>;
  deleteProject(ref: string, force?: boolean): Promise<{ project: Project; issues: number; folder: string }>;
  createIssue(project: string, input: IssueInput): Promise<Issue>;
  updateIssue(ref: string, patch: IssuePatch, expectedUpdatedAt?: string, comment?: string): Promise<Issue>;
  deleteIssue(ref: string, expectedUpdatedAt?: string): Promise<void>;
  moveIssue(ref: string, project: string, expectedUpdatedAt?: string): Promise<Issue>;
  addComment(ref: string, body: string, author?: string): Promise<TimelineEntry>;
  editComment(id: string, body: string, expectedUpdatedAt?: string, author?: string): Promise<TimelineEntry>;
  deleteComment(id: string, expectedUpdatedAt?: string): Promise<void>;
  attach(ref: string, name: string, data: Uint8Array): Promise<{ path: string; markdown: string }>;
  resolve(ref: string): Promise<Resolved>;
}
export const ISSUE_STATUSES: IssueStatus[] = ['open', 'closed'];
export const CLOSE_REASON_NAMES: Record<CloseReason, string> = { completed: '完成', 'on-hold': '搁置', 'not-planned': '不做' };
export const STATUS_NAMES: Record<IssueStatus | ProjectStatus, string> = {
  open: '开启', 'in-progress': '进行中', closed: '已关闭', active: '进行中', paused: '已暂停', completed: '已完成', archived: '已归档',
};
export function noteLink(path: string, alias: string): string {
  const label = alias.replaceAll('[', '［').replaceAll(']', '］').replaceAll('|', '｜');
  return `[[${path.replace(/\.md$/, '')}|${label}]]`;
}
export function issueLink(issue: Issue): string { return noteLink(issue.path, `#${issue.number} ${issue.title}`); }

export function projectHistory(data: Snapshot, projectId: string) {
  const issues = data.issues.filter(issue => issue.projectId === projectId);
  const byId = new Map(issues.map(issue => [issue.id, issue]));
  const history = data.timeline.filter(entry => byId.has(entry.issueId));
  const records = [...issues, ...history].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  const revision = JSON.stringify(records.map(record => [record.id, record.revision ?? record.updatedAt]));
  const entries = records.map(record => {
    const issue = 'issueId' in record ? byId.get(record.issueId)! : record;
    const heading = `#${issue.number} ${issue.title}`;
    const status = issue.status === 'closed' ? CLOSE_REASON_NAMES[issue.closeReason ?? 'completed'] : STATUS_NAMES[issue.status];
    const label = 'issueId' in record ? heading : `${heading} · ${status}`;
    const body = [`**${label}**`, record.body].filter(Boolean).join('\n\n');
    return { author: record.author, createdAt: record.createdAt, updatedAt: record.updatedAt, path: record.path, body };
  });
  return { revision, entries, issues: issues.length, comments: history.filter(entry => entry.kind === 'comment').length };
}
