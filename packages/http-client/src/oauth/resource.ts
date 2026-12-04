export function canonicalResource(url: string): string {
  const u = new URL(url)
  u.search = ''
  u.hash = ''
  return u.toString().replace(/\/$/, u.pathname === '/' ? '/' : '')
}
