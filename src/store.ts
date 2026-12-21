import { issueLink, noteLink, projectHistory } from './types';
import { sha256Hex, randomUUID } from './platform-crypto';
import { parseDocument, Document } from 'yaml';
import type { Issue, IssueInput, IssuePatch, IssueStore, IssueStatus, CloseReason, Project, ProjectInput, PromotionInput, ProjectPatch, Resolved, Snapshot, TimelineEntry, VaultAdapter } from './types';

const PROJECT_STATUSES = ['active', 'paused', 'completed', 'archived'];
const ISSUE_STATUSES = ['open', 'in-progress', 'closed'];
const CLOSE_REASONS = ['completed', 'on-hold', 'not-planned'];
const TYPES = ['local-issues/project', 'local-issues/issue', 'local-issues/comment', 'local-issues/event'];
type Metadata = Record<string, unknown>;
interface Parsed { data: Metadata; body: string; doc: Document; }
function safePath(value: string): string {
  if (typeof value !== 'string' || !value || value.includes('\\') || value.startsWith('/') || /^[a-z]:/i.test(value) || value.split('/').some(p => p === '..' || p === '.' || !p) || /[\0\r\n]/.test(value)) throw new Error('路径必须是笔记库内的相对路径');
  return value;
}
function text(value: unknown, fallback = ''): string { return typeof value === 'string' ? value : fallback; }
function strings(value: unknown): string[] { return Array.isArray(value) ? value.filter((x): x is string => typeof x === 'string') : []; }
function title(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 500 || /[\r\n\0]/.test(value)) throw new Error('标题不能为空，且必须为不超过 500 字的单行文字');
  return value.trim();
}
function fieldText(value: unknown, name: string): string { if (typeof value !== 'string') throw new Error(`${name} 必须是文本`); return value; }
function fieldList(value: unknown, name: string): string[] { if (!Array.isArray(value) || value.some(x => typeof x !== 'string' || !x.trim())) throw new Error(`${name} 必须是文本数组`); return [...new Set(value.map(x => x.trim()))]; }
function date(value: unknown): string { const s = fieldText(value, '截止日期'); if (s && (!/^\d{4}-\d{2}-\d{2}$/.test(s) || Number.isNaN(Date.parse(s)) || new Date(s).toISOString().slice(0, 10) !== s)) throw new Error('截止日期格式应为 YYYY-MM-DD'); return s; }
function status<T extends string>(value: unknown, choices: string[]): T { if (typeof value !== 'string' || !choices.includes(value)) throw new Error(`未知状态：${String(value)}`); return value as T; }
function parse(raw: string): Parsed {
  const match = raw.match(/^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!match) throw new Error('缺少 YAML 属性');
  const doc = parseDocument(match[1], { uniqueKeys: true });
  if (doc.errors.length) throw new Error(doc.errors[0].message);
  const data = doc.toJSON();
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('YAML 属性必须为对象');
  return { data, doc, body: raw.slice(match[0].length).replace(/^\r?\n/, '').replace(/\r?\n$/, '') };
}
function markdown(values: Metadata, body: string, old?: Parsed): string {
  const doc = old?.doc ?? new Document();
  for (const [key, value] of Object.entries(values)) doc.set(key, value);
  return `---\n${doc.toString({ lineWidth: 0 }).trimEnd()}\n---\n\n${body.replace(/\s+$/, '')}\n`;
}
function slug(s: string): string { return s.normalize('NFKC').replace(/[[\]#|\\/:*?"<>\x00-\x1f]/g, '-').replace(/\s+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'untitled'; }
function normalizedRef(ref: string): string {
  if (typeof ref !== 'string' || !ref.trim()) throw new Error('请提供项目、Issue 或双链');
  let s = ref.trim();
  if (s.startsWith('[[') && s.endsWith(']]')) s = s.slice(2, -2).split('|')[0].split('#')[0];
  return s.replace(/\.md$/i, '').trim();
}
function matchesPath(path: string, ref: string): boolean { const p = path.replace(/\.md$/, ''); return p === ref || p.split('/').pop() === ref; }
/** Project folder is `<title slug>-<id prefix>`; accept both the folder and the stripped slug. */
function matchesProject(project: Project, ref: string): boolean {
  if (project.id === ref || project.title === ref || matchesPath(project.path, ref)) return true;
  const folder = project.path.split('/').slice(-2, -1)[0] ?? '';
  return !!folder && (folder === ref || folder.replace(/-[0-9a-f]{8}$/i, '') === ref);
}
function unique<T>(items: T[], label: string): T { if (!items.length) throw new Error(`找不到${label}`); if (items.length > 1) throw new Error(`${label}不唯一，请使用完整双链或 ID`); return items[0]; }
const revision = sha256Hex;
function link(path: string): string { return `[[${path.replace(/\.md$/, '')}]]`; }

/** The Vault's Markdown files are authoritative; no hidden database or side index. */
export class Store implements IssueStore {
  readonly root: string;
  private pending: Promise<unknown> = Promise.resolve();
  private lastTimestamp = 0;
  constructor(readonly adapter: VaultAdapter, root = 'Local Issues', public author = '我') { this.root = safePath(root); }
  private now(): string { this.lastTimestamp = Math.max(Date.now(), this.lastTimestamp + 1); return new Date(this.lastTimestamp).toISOString(); }
  private mutate<T>(fn: () => Promise<T>): Promise<T> { const result = this.pending.then(fn); this.pending = result.catch(() => undefined); return result; }
  async snapshot(): Promise<Snapshot> {
    const result: Snapshot = { projects: [], issues: [], timeline: [], warnings: [] };
    const deleted = new Set<string>();
    const entries = await this.adapter.list();
    for (const path of entries.filter(p => p.startsWith(`${this.root}/`) && p.endsWith('.md')).sort()) {
      try {
        safePath(path);
        const raw = await this.adapter.read(path); const parsed = parse(raw); const d = parsed.data;
        if (!TYPES.includes(text(d.type))) continue;
        if ((d.type === 'local-issues/comment' || d.type === 'local-issues/issue') && d.deletedAt) {
          if (d.type === 'local-issues/issue') for (const ref of [text(d.id), path, ...strings(d.previousPaths)]) deleted.add(normalizedRef(ref));
          continue;
        }
        if (!text(d.id) || !text(d.createdAt) || !text(d.updatedAt)) throw new Error('缺少 ID 或时间属性');
        const base = { id: text(d.id), createdAt: text(d.createdAt), updatedAt: text(d.updatedAt), path, revision: revision(raw) };
        if (d.type === 'local-issues/project') {
          result.projects.push({ ...base, title: title(d.title), description: parsed.body, status: status(d.status, PROJECT_STATUSES), dueDate: text(d.dueDate) });
        } else if (d.type === 'local-issues/issue') {
          if (!text(d.projectId) || !Number.isInteger(d.number) || Number(d.number) < 1) throw new Error('缺少项目 ID 或有效编号');
          result.issues.push({ ...base, projectId: text(d.projectId), number: Number(d.number), title: title(d.title), body: parsed.body, status: d.status === 'in-progress' ? 'open' : status(d.status, ISSUE_STATUSES), ...(d.status === 'closed' ? { closeReason: d.closeReason ? status<CloseReason>(d.closeReason, CLOSE_REASONS) : 'completed' as const } : {}), labels: strings(d.labels), milestone: text(d.milestone), assignees: strings(d.assignees), parent: text(d.parent), dependencies: strings(d.dependencies), dueDate: text(d.dueDate), author: text(d.author, this.author), previousPaths: strings(d.previousPaths) });
        } else {
          if (!text(d.issueId)) throw new Error('缺少 Issue ID');
          const kind = d.type === 'local-issues/comment' ? 'comment' : 'event';
          result.timeline.push({ ...base, issueId: text(d.issueId), kind, body: parsed.body, author: text(d.author, this.author), ...(kind === 'event' ? { from: status<IssueStatus>(d.from, ISSUE_STATUSES), to: status<IssueStatus>(d.to, ISSUE_STATUSES) } : {}) });
        }
      } catch (error) { result.warnings.push(`${path}：${error instanceof Error ? error.message : String(error)}`); }
    }
    for (const collection of [result.projects, result.issues, result.timeline]) {
      const seen = new Set<string>();
      for (const entry of collection) { if (seen.has(entry.id)) result.warnings.push(`重复 ID：${entry.id}（${entry.path}）`); seen.add(entry.id); }
    }
    const issueIds = new Set(result.issues.map(x => x.id));
    result.timeline = result.timeline.filter(entry => issueIds.has(entry.issueId));
    for (const issue of result.issues) {
      if (issue.parent && !issueIds.has(issue.parent)) issue.parent = this.findRelated(result, issue.parent) ?? issue.parent;
      issue.dependencies = issue.dependencies.map(ref => issueIds.has(ref) ? ref : this.findRelated(result, ref) ?? ref);
      if (issue.parent && deleted.has(normalizedRef(issue.parent))) issue.parent = '';
      issue.dependencies = issue.dependencies.filter(ref => !deleted.has(normalizedRef(ref)));
      if (!result.projects.some(p => p.id === issue.projectId)) result.warnings.push(`${issue.path}：项目不存在`);
    }
    result.timeline.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
    result.projects.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    result.issues.sort((a, b) => b.number - a.number);
    return result;
  }
  private findRelated(snap: Snapshot, ref: string): string | undefined {
    try { return this.pickIssue(snap, ref).id; } catch { return undefined; }
  }
  private pickProject(snap: Snapshot, ref: string): Project {
    const r = normalizedRef(ref);
    return unique(snap.projects.filter(p => matchesProject(p, r)), '项目');
  }
  private pickIssue(snap: Snapshot, ref: string, project?: string): Issue {
    const r = normalizedRef(ref);
    let items = snap.issues;
    const inProject = (issue: Issue, p: Project, n: number) => issue.projectId === p.id && issue.number === n || issue.previousPaths?.some(path => path.startsWith(p.path.slice(0, p.path.lastIndexOf('/')) + '/issues/') && Number(path.split('/').at(-1)?.match(/^(\d+)-/)?.[1]) === n);
    if (project) {
      const p = this.pickProject(snap, project), n = /^#?\d+$/.test(r) ? Number(r.replace('#', '')) : undefined;
      items = items.filter(i => i.projectId === p.id || n !== undefined && inProject(i, p, n));
      if (n !== undefined) return unique(items.filter(i => inProject(i, p, n)), 'Issue');
    }
    const numbered = r.match(/^(.*?)#(\d+)$/);
    if (numbered && numbered[1]) { const p = this.pickProject(snap, numbered[1]); return unique(items.filter(i => inProject(i, p, Number(numbered[2]))), 'Issue'); }
    const n = /^#?\d+$/.test(r) ? Number(r.replace('#', '')) : undefined;
    return unique(items.filter(i => i.id === r || matchesPath(i.path, r) || i.previousPaths?.some(path => matchesPath(path, r)) || (n !== undefined && i.number === n)), 'Issue');
  }
  async getProject(ref: string): Promise<Project> { return this.pickProject(await this.snapshot(), ref); }
  async getIssue(ref: string, project?: string): Promise<Issue> { return this.pickIssue(await this.snapshot(), ref, project); }
  private conflict(actual: { updatedAt: string; revision?: string }, expected?: string): void { if (expected && actual.updatedAt !== expected && actual.revision !== expected) throw new Error('内容已被修改，请刷新后重试（冲突）'); }
  private projectMeta(p: Project): Metadata { return { type: 'local-issues/project', id: p.id, title: p.title, status: p.status, dueDate: p.dueDate, createdAt: p.createdAt, updatedAt: p.updatedAt }; }
  private issueMeta(i: Issue, snap: Snapshot): Metadata {
    const p = snap.projects.find(p => p.id === i.projectId);
    return { type: 'local-issues/issue', id: i.id, projectId: i.projectId, project: p ? link(p.path) : '', number: i.number, title: i.title, status: i.status, closeReason: i.status === 'closed' ? (i.closeReason || 'completed') : '', labels: i.labels, milestone: i.milestone, assignees: i.assignees, parent: snap.issues.find(x => x.id === i.parent) ? link(snap.issues.find(x => x.id === i.parent)!.path) : i.parent, dependencies: i.dependencies.map(id => { const item = snap.issues.find(x => x.id === id); return item ? link(item.path) : id; }), dueDate: i.dueDate, author: i.author, createdAt: i.createdAt, updatedAt: i.updatedAt };
  }
  async createProject(input: ProjectInput): Promise<Project> {
    return this.mutate(async () => this.insertProject(input, await this.snapshot()));
  }
  private async insertProject(input: ProjectInput, snap: Snapshot): Promise<Project> {
    const name = title(input.title); const id = `p-${randomUUID()}`; const time = this.now();
    const value: Project = { id, title: name, description: input.description === undefined ? '' : fieldText(input.description, '描述'), status: input.status === undefined ? 'active' : status(input.status, PROJECT_STATUSES), dueDate: input.dueDate === undefined ? '' : date(input.dueDate), createdAt: time, updatedAt: time, path: `${this.root}/${slug(name)}-${id.slice(2, 10)}/project.md` };
    if (snap.projects.some(p => p.title === name)) throw new Error('已经存在同名项目');
    const raw = markdown(this.projectMeta(value), value.description);
    await this.adapter.write(value.path, raw); return { ...value, revision: revision(raw) };
  }
  async updateProject(ref: string, patch: ProjectPatch, expectedUpdatedAt?: string): Promise<Project> {
    return this.mutate(async () => {
      const snap = await this.snapshot(); const old = this.pickProject(snap, ref); this.conflict(old, expectedUpdatedAt);
      const next = { ...old, updatedAt: this.now() };
      if (patch.title !== undefined) { next.title = title(patch.title); if (snap.projects.some(p => p.id !== old.id && p.title === next.title)) throw new Error('已经存在同名项目'); }
      if (patch.description !== undefined) next.description = fieldText(patch.description, '描述');
      if (patch.status !== undefined) next.status = status(patch.status, PROJECT_STATUSES);
      if (patch.dueDate !== undefined) next.dueDate = date(patch.dueDate);
      const previousRaw = await this.adapter.read(next.path); this.conflict({ updatedAt: '', revision: revision(previousRaw) }, old.revision);
      const raw = markdown(this.projectMeta(next), next.description, parse(previousRaw));
      await this.adapter.write(next.path, raw, previousRaw); return { ...next, revision: revision(raw) };
    });
  }
  /** Deleting a project takes its issues and attachments with it, so a non-empty project needs an explicit force. */
  async deleteProject(ref: string, force = false): Promise<{ project: Project; issues: number; folder: string }> {
    return this.mutate(async () => {
      const snap = await this.snapshot(); const project = this.pickProject(snap, ref);
      const issues = snap.issues.filter(i => i.projectId === project.id);
      if (issues.length && !force) throw new Error(`项目里还有 ${issues.length} 条议题，删除会一并移除；确认后用 --force，或先归档（project edit --state archived）。`);
      const folder = project.path.slice(0, project.path.lastIndexOf('/'));
      if (!folder.startsWith(`${this.root}/`)) throw new Error(`项目目录不在 ${this.root} 下，已拒绝删除：${folder}`);
      await this.adapter.trash(folder);
      return { project, issues: issues.length, folder };
    });
  }
  private async issueFields(base: Issue, patch: IssueInput | IssuePatch, snap: Snapshot): Promise<Issue> {
    const i = { ...base };
    if (patch.title !== undefined) i.title = title(patch.title);
    if (patch.body !== undefined) i.body = fieldText(patch.body, '描述');
    if (patch.status !== undefined) { const next = status<IssueStatus>(patch.status, ISSUE_STATUSES); i.status = next === 'in-progress' ? 'open' : next; }
    if (patch.closeReason !== undefined) i.closeReason = status<CloseReason>(patch.closeReason, CLOSE_REASONS);
    if (i.status === 'closed') i.closeReason ||= 'completed'; else delete i.closeReason;
    if (patch.labels !== undefined) i.labels = fieldList(patch.labels, '标签');
    if (patch.assignees !== undefined) i.assignees = fieldList(patch.assignees, '负责人');
    if (patch.milestone !== undefined) i.milestone = fieldText(patch.milestone, '里程碑');
    if (patch.dueDate !== undefined) i.dueDate = date(patch.dueDate);
    if (patch.author !== undefined) i.author = fieldText(patch.author, '作者').trim() || this.author;
    if (patch.parent !== undefined) { const r = fieldText(patch.parent, '父议题'); i.parent = r ? this.pickIssue(snap, r).id : ''; }
    if (patch.dependencies !== undefined) i.dependencies = fieldList(patch.dependencies, '依赖').map(r => this.pickIssue(snap, r).id);
    if (i.parent === i.id || i.dependencies.includes(i.id)) throw new Error('Issue 不能关联自身');
    const all = [...snap.issues.filter(x => x.id !== i.id), i];
    const check = (field: 'parent' | 'dependencies') => {
      const visit = (id: string, visiting: Set<string>, done: Set<string>): void => {
        if (visiting.has(id)) throw new Error(field === 'parent' ? '父子议题不能形成循环' : '依赖不能形成循环');
        if (done.has(id)) return;
        visiting.add(id); const item = all.find(x => x.id === id);
        for (const dep of item ? (field === 'parent' ? [item.parent].filter(Boolean) : item.dependencies) : []) visit(dep, visiting, done);
        visiting.delete(id); done.add(id);
      }; visit(i.id, new Set(), new Set());
    }; check('parent'); check('dependencies'); return i;
  }
  async createIssue(project: string, input: IssueInput): Promise<Issue> {
    return this.mutate(async () => {
      const snap = await this.snapshot();
      const p = this.pickProject(snap, project);
      return this.insertIssue(p, input, snap, await this.nextIssueNumber(p, snap));
    });
  }
  private async insertIssue(p: Project, input: IssueInput, snap: Snapshot, number: number, createdAt?: string): Promise<Issue> {
    const id = `i-${randomUUID()}`;
    const time = this.now();
    const base: Issue = { id, projectId: p.id, number, title: title(input.title), body: '', status: 'open', labels: [], milestone: '', assignees: [], parent: '', dependencies: [], dueDate: '', author: this.author, createdAt: createdAt ?? time, updatedAt: time, path: `${p.path.slice(0, p.path.lastIndexOf('/'))}/issues/${String(number).padStart(4, '0')}-${slug(title(input.title))}-${id.slice(2, 10)}.md` };
    const value = await this.issueFields(base, input, snap);
    const raw = markdown(this.issueMeta(value, snap), value.body);
    await this.adapter.write(value.path, raw); return { ...value, revision: revision(raw) };
  }
  async promoteIssue(source: Issue, input: PromotionInput, history: TimelineEntry[]): Promise<Project> {
    return this.mutate(async () => {
      const snap = await this.snapshot();
      const issue = this.pickIssue(snap, source.id);
      this.conflict(issue, source.revision ?? source.updatedAt);
      if (issue.status === 'closed') throw new Error('请先重新打开议题');
      const entries = snap.timeline.filter(entry => entry.issueId === issue.id);
      if (entries.length !== history.length || entries.some((entry, index) =>
        entry.id !== history[index].id || entry.revision !== history[index].revision)) {
        throw new Error('议题讨论已变更，请刷新后确认最新内容');
      }
      const origin = this.pickProject(snap, issue.projectId);
      const backlink = `来源：${noteLink(issue.path, `${origin.title} #${issue.number} ${issue.title}`)}`;
      const withSource = (body: string) => [body.trimEnd(), backlink].filter(Boolean).join('\n\n');
      const previous = await this.adapter.read(issue.path);
      this.conflict({ updatedAt: '', revision: revision(previous) }, issue.revision);
      const project = await this.insertProject({ ...input, description: withSource(input.description ?? '') }, snap);
      snap.projects.push(project);
      const created = [project.path.slice(0, project.path.lastIndexOf('/'))];
      try {
        const initial = await this.insertIssue(project, {
          title: input.issueTitle ?? issue.title, body: input.issueBody ?? issue.body,
          author: issue.author, milestone: issue.milestone,
          labels: issue.labels, assignees: issue.assignees, dueDate: issue.dueDate,
        }, snap, 1, issue.createdAt);
        for (const entry of entries) {
          const event = entry.kind === 'event' ? { from: entry.from, to: entry.to } : {};
          await this.writeTimeline(initial, entry.kind, entry.body, entry.author, event, entry);
        }
        const projectLink = noteLink(project.path, project.title);
        const message = `已升级为项目 ${projectLink}，后续进展见 ${issueLink(initial)}。`;
        const comment = await this.writeTimeline(issue, 'comment', message, this.author);
        created.push(comment.path);
        const event = await this.writeTimeline(issue, 'event', '关闭了此 Issue（完成）', this.author, { from: issue.status, to: 'closed' });
        created.push(event.path);
        // Commit the source change last so a failed promotion can be retried.
        const closed: Issue = { ...issue, status: 'closed', closeReason: 'completed', updatedAt: this.now() };
        await this.adapter.write(issue.path, markdown(this.issueMeta(closed, snap), issue.body, parse(previous)), previous);
        return project;
      } catch (error) {
        const results = await Promise.allSettled(created.map(path => this.adapter.trash(path)));
        if (results.some(result => result.status === 'rejected')) throw new Error('升级失败，部分文件未能撤回，请检查新项目和原议题', { cause: error });
        throw error;
      }
    });
  }
  async convertProject(source: Project, targetId: string, input: { title: string; body: string }, expectedHistory: string): Promise<Issue> {
    return this.mutate(async () => {
      const snap = await this.snapshot();
      const project = this.pickProject(snap, source.id);
      this.conflict(project, source.revision ?? source.updatedAt);
      if (project.status === 'archived') throw new Error('原项目已归档');
      const target = this.pickProject(snap, targetId);
      if (target.id === project.id || target.status === 'archived') throw new Error('请选择另一个未归档的项目');
      const history = projectHistory(snap, project.id);
      if (history.revision !== expectedHistory) throw new Error('原项目的议题或讨论已变更，请刷新后重试');
      const previous = await this.adapter.read(project.path);
      this.conflict({ updatedAt: '', revision: revision(previous) }, project.revision);
      const origin = `来源项目：${noteLink(project.path, project.title)}`;
      const body = [input.body.trimEnd(), origin].filter(Boolean).join('\n\n');
      const issue = await this.insertIssue(target, {
        title: input.title, body, dueDate: project.dueDate,
      }, snap, await this.nextIssueNumber(target, snap), project.createdAt);
      const created = [issue.path];
      try {
        for (const entry of history.entries) {
          // Log source status changes as context without changing the new issue's state.
          const comment = await this.writeTimeline(issue, 'comment', entry.body, entry.author, {}, entry);
          created.push(comment.path);
        }
        // Vault edits can arrive while a long discussion is being copied.
        const latest = await this.snapshot();
        if (projectHistory(latest, project.id).revision !== expectedHistory) {
          throw new Error('复制期间原项目有更新，请刷新后重试');
        }
        if (this.pickProject(latest, target.id).status === 'archived') throw new Error('目标项目已归档');
        const archived: Project = { ...project, status: 'archived', updatedAt: this.now() };
        const destination = `已转为议题：${noteLink(issue.path, `${target.title} #${issue.number} ${issue.title}`)}`;
        const description = [project.description, destination].filter(Boolean).join('\n\n');
        await this.adapter.write(project.path, markdown(this.projectMeta(archived), description, parse(previous)), previous);
        return issue;
      } catch (error) {
        const results = await Promise.allSettled(created.map(path => this.adapter.trash(path)));
        if (results.some(result => result.status === 'rejected')) throw new Error('转换失败，部分文件未能撤回，请检查目标项目', { cause: error });
        throw error;
      }
    });
  }
  async updateIssue(ref: string, patch: IssuePatch, expectedUpdatedAt?: string, comment?: string): Promise<Issue> {
    return this.mutate(async () => {
      const snap = await this.snapshot(); const old = this.pickIssue(snap, ref); this.conflict(old, expectedUpdatedAt);
      const actor = patch.actor === undefined ? this.author : fieldText(patch.actor, '操作者').trim() || this.author;
      if (comment !== undefined && !fieldText(comment, '评论').trim()) throw new Error('评论不能为空');
      const value = await this.issueFields({ ...old, updatedAt: this.now() }, patch, snap);
      const previousRaw = await this.adapter.read(old.path); this.conflict({ updatedAt: '', revision: revision(previousRaw) }, old.revision);
      const raw = markdown(this.issueMeta(value, snap), value.body, parse(previousRaw));
      if (comment !== undefined) await this.writeTimeline(old, 'comment', comment, actor);
      await this.adapter.write(value.path, raw, previousRaw);
      if (value.status !== old.status || value.closeReason !== old.closeReason) await this.writeTimeline(value, 'event', value.status === 'closed' ? `关闭了此 Issue（${({ completed: '完成', 'on-hold': '搁置', 'not-planned': '不做' } as const)[value.closeReason || 'completed']}）` : '重新打开了此 Issue', actor, { from: old.status, to: value.status });
      return { ...value, revision: revision(raw) };
    });
  }
  private async nextIssueNumber(project: Project, snap: Snapshot): Promise<number> {
    // Deleted Markdown records reserve their numbers as well.
    const folder = project.path.slice(0, project.path.lastIndexOf('/')) + '/issues/';
    const numbers: number[] = [];
    for (const path of (await this.adapter.list()).filter(path => path.startsWith(this.root + '/') && path.endsWith('.md'))) {
      if (path.startsWith(folder)) numbers.push(Number(path.slice(folder.length).match(/^(\d+)-/)?.[1]) || 0);
      try {
        const { data } = parse(await this.adapter.read(path));
        if (data.type !== 'local-issues/issue') continue;
        if (data.projectId === project.id && Number.isInteger(data.number)) numbers.push(Number(data.number));
        for (const previous of strings(data.previousPaths)) if (previous.startsWith(folder)) numbers.push(Number(previous.slice(folder.length).match(/^(\d+)-/)?.[1]) || 0);
      } catch { /* snapshot() already reports malformed notes. */ }
    }
    return Math.max(0, ...numbers, ...snap.issues.filter(issue => issue.projectId === project.id).map(issue => issue.number)) + 1;
  }
  async deleteIssue(ref: string, expectedUpdatedAt?: string): Promise<void> {
    await this.mutate(async () => {
      const old = this.pickIssue(await this.snapshot(), ref); this.conflict(old, expectedUpdatedAt);
      const previousRaw = await this.adapter.read(old.path); this.conflict({ updatedAt: '', revision: revision(previousRaw) }, old.revision);
      await this.adapter.write(old.path, markdown({ deletedAt: this.now() }, old.body, parse(previousRaw)), previousRaw);
    });
  }
  async moveIssue(ref: string, project: string, expectedUpdatedAt?: string): Promise<Issue> {
    return this.mutate(async () => {
      const snap = await this.snapshot(), old = this.pickIssue(snap, ref), target = this.pickProject(snap, project);
      this.conflict(old, expectedUpdatedAt);
      if (target.id === old.projectId) return old;
      const number = await this.nextIssueNumber(target, snap);
      const targetFolder = target.path.slice(0, target.path.lastIndexOf('/'));
      const next = { ...old, projectId: target.id, number, updatedAt: this.now(), previousPaths: [...new Set([...(old.previousPaths || []), old.path])], path: `${targetFolder}/issues/${String(number).padStart(4, '0')}-${slug(old.title)}-${old.id.slice(2, 10)}.md` };
      const previousRaw = await this.adapter.read(old.path); this.conflict({ updatedAt: '', revision: revision(previousRaw) }, old.revision);
      const raw = markdown({ ...this.issueMeta(next, snap), previousPaths: next.previousPaths }, next.body, parse(previousRaw));
      const timeline = old.path.slice(0, old.path.lastIndexOf('/issues/')) + `/timeline/${old.id}`;
      const destination = `${targetFolder}/timeline/${old.id}`;
      let movedTimeline = false;
      await this.adapter.write(old.path, raw, previousRaw);
      try {
        if (await this.adapter.exists(timeline)) { await this.adapter.rename(timeline, destination); movedTimeline = true; }
        await this.adapter.rename(old.path, next.path);
      } catch (error) {
        try {
          if (movedTimeline) await this.adapter.rename(destination, timeline);
          await this.adapter.write(old.path, previousRaw, raw);
        } catch { throw new Error('移动未完成，原文已保留；请刷新后检查议题位置。'); }
        throw error;
      }
      return this.getIssue(old.id);
    });
  }
  private async writeTimeline(issue: Issue, kind: 'comment' | 'event', body: string, author: string, event: Metadata = {}, original?: Pick<TimelineEntry, 'createdAt' | 'updatedAt'>): Promise<TimelineEntry> {
    const id = `${kind === 'comment' ? 'c' : 'e'}-${randomUUID()}`; const createdAt = original?.createdAt ?? this.now();
    const updatedAt = original?.updatedAt ?? createdAt;
    const path = `${issue.path.slice(0, issue.path.lastIndexOf('/issues/'))}/timeline/${issue.id}/${id}.md`;
    const value: TimelineEntry = { id, issueId: issue.id, kind, body, author, createdAt, updatedAt, path, ...(event as { from?: IssueStatus; to?: IssueStatus }) };
    const raw = markdown({ type: `local-issues/${kind}`, id, issueId: issue.id, issue: link(issue.path), author, createdAt, updatedAt, ...event }, body);
    await this.adapter.write(path, raw); return { ...value, revision: revision(raw) };
  }
  async addComment(ref: string, body: string, author = this.author): Promise<TimelineEntry> {
    return this.mutate(async () => {
      if (!fieldText(body, '评论').trim()) throw new Error('评论不能为空');
      return this.writeTimeline(this.pickIssue(await this.snapshot(), ref), 'comment', body, fieldText(author, '作者').trim() || this.author);
    });
  }
  async editComment(id: string, body: string, expectedUpdatedAt?: string, author?: string): Promise<TimelineEntry> {
    return this.mutate(async () => {
      if (!fieldText(body, '评论').trim()) throw new Error('评论不能为空');
      const old = unique((await this.snapshot()).timeline.filter(c => c.id === id && c.kind === 'comment'), '评论'); this.conflict(old, expectedUpdatedAt);
      const value = { ...old, body, ...(author !== undefined ? { author: fieldText(author, '作者').trim() || this.author } : {}), updatedAt: this.now() };
      const previousRaw = await this.adapter.read(value.path); this.conflict({ updatedAt: '', revision: revision(previousRaw) }, old.revision);
      const raw = markdown({ updatedAt: value.updatedAt, ...(author !== undefined ? { author: value.author } : {}) }, body, parse(previousRaw));
      await this.adapter.write(value.path, raw, previousRaw); return { ...value, revision: revision(raw) };
    });
  }
  async deleteComment(id: string, expectedUpdatedAt?: string): Promise<void> {
    await this.mutate(async () => {
      const old = unique((await this.snapshot()).timeline.filter(c => c.id === id && c.kind === 'comment'), '评论'); this.conflict(old, expectedUpdatedAt);
      const previousRaw = await this.adapter.read(old.path); this.conflict({ updatedAt: '', revision: revision(previousRaw) }, old.revision);
      const raw = markdown({ deletedAt: this.now() }, old.body, parse(previousRaw));
      await this.adapter.write(old.path, raw, previousRaw);
    });
  }
  async attach(ref: string, name: string, data: Uint8Array): Promise<{ path: string; markdown: string }> {
    return this.mutate(async () => {
      const snap = await this.snapshot();
      try { this.pickIssue(snap, ref); } catch { this.pickProject(snap, ref); }
      if (typeof name !== 'string' || !name.trim() || /[\\/\0\r\n]/.test(name) || name === '.' || name === '..') throw new Error('附件文件名无效');
      if (!(data instanceof Uint8Array) || !data.length || data.length > 50 * 1024 * 1024) throw new Error('附件必须为 1 字节至 50 MB');
      const clean = name.replace(/[[\]#|:*?"<>]/g, '-').slice(-150);
      const path = safePath(`resource/local-issues/${randomUUID().slice(0, 8)}-${clean}`);
      await this.adapter.writeBinary(path, data);
      const image = /\.(png|jpe?g|gif|webp|bmp|avif|svg)$/i.test(clean);
      return { path, markdown: `${image ? '!' : ''}[[${path}]]` };
    });
  }
  async resolve(ref: string): Promise<Resolved> {
    const r = normalizedRef(ref); const snap = await this.snapshot();
    const issues = snap.issues.filter(i => i.id === r || matchesPath(i.path, r) || i.previousPaths?.some(path => matchesPath(path, r)));
    const projects = snap.projects.filter(p => matchesProject(p, r));
    if (issues.length + projects.length > 1) throw new Error('链接不唯一，请使用完整路径或 ID');
    if (issues.length) return { kind: 'issue', value: issues[0] };
    if (projects.length) return { kind: 'project', value: projects[0] };
    if (r.includes('#') || /^\d+$/.test(r)) return { kind: 'issue', value: this.pickIssue(snap, r) };
    safePath(r);
    const path = unique((await this.adapter.list()).filter(p => p.endsWith('.md') && matchesPath(p, r)), '笔记');
    return { kind: 'note', path, body: await this.adapter.read(path) };
  }
}
