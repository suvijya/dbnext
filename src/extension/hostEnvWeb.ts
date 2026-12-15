/** Web build replacement for hostEnv.ts: the browser extension host cannot run git or local processes. */
export function nodeExtensionHost(): boolean {
  return false;
}
