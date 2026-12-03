import {
  APP_PATH_CHANGED_EVENT,
  pushAppPathState,
  replaceAppPathState,
  resolveCurrentAppPathname,
} from "@/lib/appPathNavigation";

const OFFICE_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface OfficeAppRoute { matched: boolean; noteId: string | null }

export function parseOfficeAppPath(pathname: string): OfficeAppRoute {
  const normalized = pathname.replace(/\/+$/, "") || "/";
  const match = normalized.match(/^\/office\/([^/]+)$/i);
  if (!match) return { matched: false, noteId: null };
  let candidate = match[1];
  try { candidate = decodeURIComponent(candidate); } catch { return { matched: false, noteId: null }; }
  return OFFICE_ID_RE.test(candidate) ? { matched: true, noteId: candidate } : { matched: false, noteId: null };
}

export function getCurrentOfficeAppRoute(): OfficeAppRoute {
  return parseOfficeAppPath(resolveCurrentAppPathname());
}

export function pushOfficeAppPath(noteId: string): void {
  pushAppPathState(`/office/${encodeURIComponent(noteId)}`);
}

export function replaceOfficeAppPath(noteId: string): void {
  replaceAppPathState(`/office/${encodeURIComponent(noteId)}`);
}
