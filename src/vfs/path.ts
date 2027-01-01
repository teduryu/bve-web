/**
 * Windows-compatible virtual path utilities for BVE Trainsim 5/6.
 * Converts backslashes to forward slashes, strips drive letters, and collapses `.` / `..`.
 */

export function normalizePath(input: string): string {
  const cleaned = input
    .trim()
    .replace(/^['"]|['"]$/g, '')
    .replace(/\\/g, '/')
    .replace(/^[a-zA-Z]:/, '');

  const segments = cleaned.split('/');
  const out: string[] = [];

  for (const seg of segments) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (out.length > 0) {
        out.pop();
      }
      // Clamp traversal above VFS root instead of retaining leading `..`
    } else {
      out.push(seg);
    }
  }

  return out.join('/').normalize('NFC');
}

export function toLookupKey(input: string): string {
  return normalizePath(input).toLowerCase();
}

export function getDirname(filePath: string): string {
  const normalized = normalizePath(filePath);
  const idx = normalized.lastIndexOf('/');
  return idx === -1 ? '' : normalized.slice(0, idx);
}

export function resolveRelativePath(baseFilePath: string, relativePath: string): string {
  const dir = getDirname(baseFilePath);
  const rel = relativePath.trim().replace(/^['"]|['"]$/g, '').replace(/\\/g, '/');
  // Rooted POSIX paths (`/foo`) or Windows drive paths (`C:/foo`) are already absolute
  if (rel.startsWith('/') || /^[a-zA-Z]:\//.test(rel)) {
    return normalizePath(rel.replace(/^[a-zA-Z]:\//, ''));
  }
  if (!dir) return normalizePath(rel);
  return normalizePath(`${dir}/${rel}`);
}

export function getExtension(filePath: string): string {
  const normalized = normalizePath(filePath);
  const slashIdx = normalized.lastIndexOf('/');
  const name = slashIdx === -1 ? normalized : normalized.slice(slashIdx + 1);
  const dotIdx = name.lastIndexOf('.');
  return dotIdx <= 0 ? '' : name.slice(dotIdx).toLowerCase();
}
