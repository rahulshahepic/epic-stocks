/**
 * The sign-in URL for a visitor who is not (or no longer) signed in,
 * keeping the destination only where returning there is the point:
 * deep links into admin and content, the planning page, the annual
 * summary, and the task pages a signed-out visitor may have been sent
 * to (which return via ?intent=). Every other route starts at the
 * front door after sign-in.
 *
 * The router guard (a logged-out visit) and the platform's 401 handler
 * (a session that died mid-visit) share this so the two paths can
 * never drift apart.
 */
export function signInUrlFor(pathname: string, search = '', hash = ''): string {
  const intent = ['/connect-ai', '/import', '/retirement', '/comp-calculator'].includes(pathname)
    ? `?intent=${encodeURIComponent(pathname)}` : ''
  const annualSummary = hash === '#annual-summary' && ['/', '/events'].includes(pathname)
  const adminPage = ['/admin', '/content'].includes(pathname)
  const next = adminPage
    ? pathname + search + hash
    : pathname === '/planning'
      ? pathname + search
      : annualSummary ? '/events#annual-summary' : undefined
  return next ? `/login?next=${encodeURIComponent(next)}` : `/login${intent}`
}
