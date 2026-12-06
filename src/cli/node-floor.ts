/**
 * The oldest Node.js the CLI runs on, the same as `engines.node`. Node 24.19 bundles OpenSSL 3.5, which verifies control's
 * ML-DSA certificates and offers hybrid post-quantum key exchange, and it reports the group a connection negotiated.
 * npm only warns about `engines`, so the CLI checks for itself before it loads anything else.
 */
export const MIN_NODE_VERSION = '24.19.0';

const parse = (version: string): number[] =>
  version
    .replace(/^v/, '')
    .split('.')
    .map((part) => Number.parseInt(part, 10) || 0);

/** Why the running runtime cannot run the CLI, or null when it can. The standalone binary (Bun) is checked separately. */
export function nodeFloorError(versions: { node?: string; bun?: string }): string | null {
  if (versions.bun) return null;
  const running = parse(versions.node ?? '0');
  const floor = parse(MIN_NODE_VERSION);
  for (let i = 0; i < floor.length; i++) {
    if ((running[i] ?? 0) > floor[i]) return null;
    if ((running[i] ?? 0) < floor[i])
      return `tug needs Node.js ${MIN_NODE_VERSION} or newer for post-quantum key exchange with control and its ML-DSA certificates, and this is Node.js ${versions.node ?? 'unknown'}; install a current release from nodejs.org`;
  }
  return null;
}
