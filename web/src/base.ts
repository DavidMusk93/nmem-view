// Sub-path deployment support: nmem-view can be served under a URL prefix
// (e.g. /nmem-view) by a reverse proxy / tunnel. Vite injects the configured
// base at build time, so every runtime URL goes through these helpers.

const rawBase = import.meta.env.BASE_URL ?? '/';

/** Normalized base path without trailing slash, e.g. "" or "/nmem-view". */
export const BASE_PATH = rawBase.replace(/\/+$/, '');

/** Prefix a root-relative path ("/api/x") with the deployment base path. */
export function withBase(path: string): string {
  if (!path.startsWith('/')) return `${BASE_PATH}/${path}`;
  return `${BASE_PATH}${path}`;
}

/** Strip the deployment base path from a browser pathname. */
export function stripBase(pathname: string): string {
  if (BASE_PATH && pathname.startsWith(BASE_PATH)) {
    const rest = pathname.slice(BASE_PATH.length);
    return rest === '' ? '/' : rest;
  }
  return pathname;
}
