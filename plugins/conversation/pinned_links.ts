// 项目共享的置顶调试链接与关键信息（按项目根路径 / worktree 归属存在插件 SQLite 中，同项目全会话共享）。
import { signal } from "nsh";
import {
  pathFileName,
  pathStartsWith,
  pathStyle,
  store as sdkStore,
  workspaceDirectory,
} from "smelt/sdk";

let store = sdkStore;

/** 共享内置模块运行时，由宿主插件注入带插件身份的作用域 `store`。 */
export function configurePinnedLinksStore(pluginStore: typeof sdkStore): void {
  store = pluginStore;
}

export interface PinnedNote {
  note_id: string;
  source_text: string;
  pinned_at: number;
}

export interface PinnedLink {
  link_id: string;
  note_id: string;
  label: string;
  url: string;
  position: number;
}

export interface ProjectPinState {
  notes: PinnedNote[];
  links: PinnedLink[];
}

const EMPTY_STATE: ProjectPinState = { notes: [], links: [] };

const pinStateByProject = signal<Record<string, ProjectPinState>>({});
const loadedProjects = new Set<string>();
const loadingProjects = new Set<string>();
const dismissedAutoTexts = new Set<string>();

let schemaReady: Promise<void> | null = null;
let writeQueue: Promise<void> = Promise.resolve();

function ensureSchema(): Promise<void> {
  if (!schemaReady) {
    schemaReady = (async () => {
      await store.execute(`
        CREATE TABLE IF NOT EXISTS project_pinned_notes (
          project_key TEXT NOT NULL,
          note_id TEXT NOT NULL,
          source_text TEXT NOT NULL,
          pinned_at INTEGER NOT NULL,
          PRIMARY KEY (project_key, note_id)
        );
      `);
      await store.execute(`
        CREATE TABLE IF NOT EXISTS project_pinned_links (
          project_key TEXT NOT NULL,
          link_id TEXT NOT NULL,
          note_id TEXT NOT NULL,
          label TEXT NOT NULL,
          url TEXT NOT NULL,
          position INTEGER NOT NULL,
          PRIMARY KEY (project_key, link_id)
        );
      `);
    })().catch((err) => {
      schemaReady = null;
      console.warn("[conversation] 初始化置顶链接表失败：", err);
      throw err;
    });
  }
  return schemaReady;
}

function enqueueWrite(work: () => Promise<void>): Promise<void> {
  const next = writeQueue.then(work, work);
  writeQueue = next.catch((err) => {
    console.warn("[conversation] 写入置顶链接失败：", err);
  });
  return next;
}

function nextId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

/** 解析 cwd 所属的打开项目根路径（含 worktree 归并到同一项目根）。 */
export function resolveProjectRoot(
  machine: string | null | undefined,
  cwd: string | null | undefined,
): string | null {
  if (!cwd) return null;
  const style = pathStyle(machine ?? null);
  const roots: string[] = workspaceDirectory(machine ?? null)?.projects ?? [];
  let best: string | null = null;
  for (const root of roots) {
    if (!pathStartsWith(style, cwd, root)) continue;
    if (best == null || root.length > best.length) best = root;
  }
  return best;
}

export function resolveProjectName(
  machine: string | null | undefined,
  cwd: string | null | undefined,
): string | null {
  const best = resolveProjectRoot(machine, cwd);
  return best ? pathFileName(pathStyle(machine ?? null), best) : null;
}

function normalizeScopePath(machine: string | null | undefined, cwd: string): string {
  const style = pathStyle(machine ?? null);
  let p = cwd.trim();
  if (style === "windows") {
    p = p.replace(/[\\/]+$/, "");
    if (/^[a-zA-Z]:$/.test(p)) p += "\\";
    return p.toLowerCase();
  }
  p = p.replace(/\/+$/, "");
  return p || "/";
}

export function projectScopeKey(
  machine: string | null | undefined,
  cwd: string | null | undefined,
): string | null {
  if (!cwd) return null;
  return `${machine ?? ""}\0${normalizeScopePath(machine, cwd)}`;
}

export function projectPinState(projectKey: string | null | undefined): ProjectPinState {
  if (!projectKey) return EMPTY_STATE;
  return pinStateByProject()[projectKey] ?? EMPTY_STATE;
}

function setProjectPinState(projectKey: string, next: ProjectPinState) {
  pinStateByProject.set({
    ...pinStateByProject(),
    [projectKey]: next,
  });
}

export function isTextPinnedForProject(
  projectKey: string | null | undefined,
  text: string,
): boolean {
  if (!projectKey || !text) return false;
  const trimmed = text.trim();
  if (!trimmed) return false;
  return projectPinState(projectKey).notes.some((n) => n.source_text.trim() === trimmed);
}

export async function ensureProjectPinsLoaded(projectKey: string): Promise<void> {
  if (!projectKey || loadedProjects.has(projectKey) || loadingProjects.has(projectKey)) return;
  loadingProjects.add(projectKey);
  try {
    await ensureSchema();
    const notesRows = await store.query(
      "SELECT note_id, source_text, pinned_at FROM project_pinned_notes WHERE project_key = ? ORDER BY pinned_at DESC",
      [projectKey],
    );
    const linkRows = await store.query(
      "SELECT link_id, note_id, label, url, position FROM project_pinned_links WHERE project_key = ? ORDER BY position ASC",
      [projectKey],
    );
    const notes: PinnedNote[] = Array.isArray(notesRows)
      ? notesRows.map((r: any) => ({
          note_id: String(r.note_id ?? ""),
          source_text: String(r.source_text ?? ""),
          pinned_at: Number(r.pinned_at ?? 0),
        }))
      : [];
    const links: PinnedLink[] = Array.isArray(linkRows)
      ? linkRows.map((r: any) => ({
          link_id: String(r.link_id ?? ""),
          note_id: String(r.note_id ?? ""),
          label: String(r.label ?? ""),
          url: String(r.url ?? ""),
          position: Number(r.position ?? 0),
        }))
      : [];
    loadedProjects.add(projectKey);
    setProjectPinState(projectKey, { notes, links });
  } catch (err) {
    console.warn("[conversation] 读取项目置顶链接失败：", err);
  } finally {
    loadingProjects.delete(projectKey);
  }
}

function stripTrailingPunct(raw: string): string {
  let url = raw.trim();
  const trailingRe = /[.,;:!?'"`>\]}，。；！？、）】》」』]+$/;
  while (trailingRe.test(url)) {
    const ch = url.slice(-1);
    if (ch === ")" || ch === "]") {
      const open = ch === ")" ? "(" : "[";
      const opens = (url.match(new RegExp(`\\${open}`, "g")) ?? []).length;
      const closes = (url.match(new RegExp(`\\${ch}`, "g")) ?? []).length;
      if (closes <= opens) break;
    }
    url = url.slice(0, -1);
  }
  return url;
}

function fallbackLabelFromUrl(url: string): string {
  try {
    const parsed = new URL(url);
    const segs = parsed.pathname.split("/").filter(Boolean);
    if (segs.length > 0) {
      const last = decodeURIComponent(segs[segs.length - 1]);
      if (last && last.length <= 28) return last;
    }
    return parsed.host || url;
  } catch {
    return url.replace(/^https?:\/\//i, "").slice(0, 28);
  }
}

function cleanPrefixLabel(prefix: string): string {
  let s = prefix
    .replace(/^\s*(?:[-*•+>]|\d+[.)])\s*/, "")
    .replace(/[`*_~]/g, "")
    .replace(/\s*[:：\-—–>]+\s*$/, "")
    .trim();
  if (!s || /https?:\/\//i.test(s) || s.length > 36) return "";
  return s;
}

/** 从助手消息 Markdown 中提取 `[名称]: URL`、`[名称](URL)` 与裸 URL，按 URL 去重。 */
export function extractLinksFromMarkdown(text: string): Array<{ label: string; url: string }> {
  const result: Array<{ label: string; url: string }> = [];
  const seen = new Set<string>();

  const pushLink = (label: string, rawUrl: string) => {
    const url = stripTrailingPunct(rawUrl);
    if (!/^https?:\/\/\S+$/i.test(url) || seen.has(url)) return;
    seen.add(url);
    const cleanLabel = label.trim().slice(0, 40) || fallbackLabelFromUrl(url);
    result.push({ label: cleanLabel, url });
  };

  for (const line of text.split(/\r?\n/)) {
    // 1. Markdown 行内链接 `[label](https://...)`
    const mdRe = /\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/gi;
    let mdMatch: RegExpExecArray | null;
    while ((mdMatch = mdRe.exec(line)) !== null) {
      pushLink(mdMatch[1].replace(/[`*_]/g, ""), mdMatch[2]);
    }

    // 2. 裸 URL（含反引号包裹如 `https://localhost:8080/`）
    const urlRe = /https?:\/\/[^\s<>"'`)\]]+/gi;
    let m: RegExpExecArray | null;
    while ((m = urlRe.exec(line)) !== null) {
      const prefix = line.slice(0, m.index);
      const label = cleanPrefixLabel(prefix);
      pushLink(label, m[0]);
    }
  }

  return result;
}

export async function togglePinMessageForProject(projectKey: string, text: string): Promise<void> {
  if (!projectKey) return;
  const trimmed = text.trim();
  if (!trimmed) return;
  await ensureProjectPinsLoaded(projectKey);

  const cur = projectPinState(projectKey);
  const existing = cur.notes.find((n) => n.source_text.trim() === trimmed);
  if (existing) {
    await removePinnedNote(projectKey, existing.note_id);
    return;
  }
  dismissedAutoTexts.delete(`${projectKey}\0${trimmed}`);
  await pinNoteWithLinks(projectKey, trimmed);
}

function isDevServiceUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase();
    return (
      host === "localhost" ||
      host === "127.0.0.1" ||
      host === "0.0.0.0" ||
      host === "[::1]" ||
      parsed.port !== ""
    );
  } catch {
    return false;
  }
}

/** 若回复包含本地或带端口的开发服务地址，自动提取其链接并置顶到当前工作区。 */
export async function autoPinDevLinksForWorkspace(
  projectKey: string,
  text: string,
): Promise<void> {
  if (!projectKey) return;
  const trimmed = text.trim();
  if (!trimmed || dismissedAutoTexts.has(`${projectKey}\0${trimmed}`)) return;
  const extracted = extractLinksFromMarkdown(trimmed);
  if (!extracted.some((l) => isDevServiceUrl(l.url))) return;

  await ensureProjectPinsLoaded(projectKey);
  const cur = projectPinState(projectKey);
  if (cur.notes.some((n) => n.source_text.trim() === trimmed)) return;
  await pinNoteWithLinks(projectKey, trimmed, extracted);
}

async function pinNoteWithLinks(
  projectKey: string,
  trimmed: string,
  preExtracted?: Array<{ label: string; url: string }>,
): Promise<void> {
  const cur = projectPinState(projectKey);
  const noteId = nextId("note");
  const pinnedAt = Date.now();
  const extracted = preExtracted ?? extractLinksFromMarkdown(trimmed);
  const existingUrls = new Set(cur.links.map((l) => l.url));
  let nextPos = cur.links.reduce((max, l) => Math.max(max, l.position + 1), 0);

  const newLinks: PinnedLink[] = [];
  for (const item of extracted) {
    if (existingUrls.has(item.url)) continue;
    existingUrls.add(item.url);
    newLinks.push({
      link_id: nextId("link"),
      note_id: noteId,
      label: item.label,
      url: item.url,
      position: nextPos++,
    });
  }

  const nextNote: PinnedNote = { note_id: noteId, source_text: trimmed, pinned_at: pinnedAt };
  setProjectPinState(projectKey, {
    notes: [nextNote, ...cur.notes],
    links: [...cur.links, ...newLinks],
  });

  await enqueueWrite(async () => {
    await ensureSchema();
    const stmts: Array<{ sql: string; params?: unknown[] }> = [
      {
        sql: "INSERT OR REPLACE INTO project_pinned_notes (project_key, note_id, source_text, pinned_at) VALUES (?, ?, ?, ?)",
        params: [projectKey, noteId, trimmed, pinnedAt],
      },
    ];
    for (const l of newLinks) {
      stmts.push({
        sql: "INSERT OR REPLACE INTO project_pinned_links (project_key, link_id, note_id, label, url, position) VALUES (?, ?, ?, ?, ?, ?)",
        params: [projectKey, l.link_id, l.note_id, l.label, l.url, l.position],
      });
    }
    await store.write(stmts);
  });
}

export async function addCustomProjectLink(
  projectKey: string,
  label: string,
  rawUrl: string,
): Promise<void> {
  if (!projectKey) return;
  const trimmedUrl = rawUrl.trim();
  const url = /^https?:\/\//i.test(trimmedUrl) ? trimmedUrl : `http://${trimmedUrl}`;
  if (!/^https?:\/\/\S+$/i.test(url)) return;
  await ensureProjectPinsLoaded(projectKey);

  const cur = projectPinState(projectKey);
  const cleanLabel = label.trim() || fallbackLabelFromUrl(url);
  const nextPos = cur.links.reduce((max, l) => Math.max(max, l.position + 1), 0);
  const existing = cur.links.find((l) => l.url === url);
  if (existing) {
    const updated = cur.links.map((l) =>
      l.link_id === existing.link_id ? { ...l, label: cleanLabel } : l,
    );
    setProjectPinState(projectKey, { ...cur, links: updated });
    await enqueueWrite(async () => {
      await ensureSchema();
      await store.execute(
        "UPDATE project_pinned_links SET label = ? WHERE project_key = ? AND link_id = ?",
        [cleanLabel, projectKey, existing.link_id],
      );
    });
    return;
  }

  const link: PinnedLink = {
    link_id: nextId("link"),
    note_id: "",
    label: cleanLabel,
    url,
    position: nextPos,
  };
  setProjectPinState(projectKey, { ...cur, links: [...cur.links, link] });
  await enqueueWrite(async () => {
    await ensureSchema();
    await store.execute(
      "INSERT OR REPLACE INTO project_pinned_links (project_key, link_id, note_id, label, url, position) VALUES (?, ?, ?, ?, ?, ?)",
      [projectKey, link.link_id, link.note_id, link.label, link.url, link.position],
    );
  });
}

export async function removePinnedLink(projectKey: string, linkId: string): Promise<void> {
  if (!projectKey || !linkId) return;
  const cur = projectPinState(projectKey);
  setProjectPinState(projectKey, {
    ...cur,
    links: cur.links.filter((l) => l.link_id !== linkId),
  });
  await enqueueWrite(async () => {
    await ensureSchema();
    await store.execute(
      "DELETE FROM project_pinned_links WHERE project_key = ? AND link_id = ?",
      [projectKey, linkId],
    );
  });
}

export async function removePinnedNote(projectKey: string, noteId: string): Promise<void> {
  if (!projectKey || !noteId) return;
  const cur = projectPinState(projectKey);
  const removed = cur.notes.find((n) => n.note_id === noteId);
  if (removed) dismissedAutoTexts.add(`${projectKey}\0${removed.source_text.trim()}`);
  setProjectPinState(projectKey, {
    notes: cur.notes.filter((n) => n.note_id !== noteId),
    links: cur.links.filter((l) => l.note_id !== noteId),
  });
  await enqueueWrite(async () => {
    await ensureSchema();
    await store.write([
      {
        sql: "DELETE FROM project_pinned_links WHERE project_key = ? AND note_id = ?",
        params: [projectKey, noteId],
      },
      {
        sql: "DELETE FROM project_pinned_notes WHERE project_key = ? AND note_id = ?",
        params: [projectKey, noteId],
      },
    ]);
  });
}

export async function clearProjectPins(projectKey: string): Promise<void> {
  if (!projectKey) return;
  for (const n of projectPinState(projectKey).notes) {
    dismissedAutoTexts.add(`${projectKey}\0${n.source_text.trim()}`);
  }
  setProjectPinState(projectKey, EMPTY_STATE);
  await enqueueWrite(async () => {
    await ensureSchema();
    await store.write([
      {
        sql: "DELETE FROM project_pinned_links WHERE project_key = ?",
        params: [projectKey],
      },
      {
        sql: "DELETE FROM project_pinned_notes WHERE project_key = ?",
        params: [projectKey],
      },
    ]);
  });
}
