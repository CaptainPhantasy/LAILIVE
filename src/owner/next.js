// Where the owner workspace sends him after signing in. Only the platform console is
// allowed, so the parameter can never send a signed-in owner to another site.
export const ALLOWED_NEXT = ['/admin/'];
export function nextPath(search) {
  const value = new URLSearchParams(search || '').get('next');
  const normalized = value === '/admin' ? '/admin/' : value;
  return ALLOWED_NEXT.includes(normalized) ? normalized : '';
}
