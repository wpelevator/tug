import { isIP } from 'node:net';
import { isPublicAddress } from '../node-address.ts';
import { shellQuote as sh } from './install.ts';
import type { ControlBinding } from './upgrade.ts';

/**
 * Where `control setup` publishes the mTLS port. Control is never published on every interface by default: it binds the
 * address the control URL names when that address belongs to the host, keeps an explicit binding on a rerun, and
 * otherwise needs a choice (a terminal menu, or `--bind`). `0.0.0.0` and `::` are the explicit way to go public.
 */

/** A global address of the control host, as `ip -o addr show scope global` reports it. */
export interface HostAddress {
  interface: string;
  address: string;
  private: boolean;
}

export interface HostProbe {
  /** Global IPv4 and IPv6 addresses, private ones first; empty when the host could not say. */
  addresses: HostAddress[];
  /** What the control URL's host resolves to on the control host (the literal itself for an IP). */
  resolved: string[];
}

const CONTAINER_INTERFACE = /^(docker\d+|br-[0-9a-f]{12}|veth\S*|cni\d+)$/;
const WILDCARDS = new Set(['0.0.0.0', '::']);
/** Loopback is on every host but never listed as global; a host-networked agent on the same host reaches it. */
const isLoopback = (ip: string): boolean => ip === '::1' || /^127\./.test(ip);

export const isWildcard = (ip: string): boolean => WILDCARDS.has(normalizeIp(ip));

function normalizeIp(ip: string): string {
  return ip.replace(/^\[|\]$/g, '').toLowerCase();
}

/** The control URL's host without IPv6 brackets. */
export function urlHost(controlUrl: string): string {
  return normalizeIp(new URL(controlUrl).hostname);
}

/**
 * The remote script that lists the host's global addresses and resolves `host` there. A name is resolved on the control
 * host, not here: what matters is which of its own addresses the name points at.
 */
export function hostProbeScript(host: string): string {
  const resolve =
    isIP(host) !== 0
      ? `echo ${sh(host)}`
      : `getent ahosts ${sh(host)} 2>/dev/null | awk '{print $1}' | sort -u || true`;
  return [
    "echo '#tug-addresses'",
    'ip -o addr show scope global 2>/dev/null || true',
    "echo '#tug-resolved'",
    resolve,
  ].join('\n');
}

export function parseHostProbe(output: string): HostProbe {
  const addresses: HostAddress[] = [];
  const resolved: string[] = [];
  let section = '';
  for (const raw of output.split('\n')) {
    const line = raw.trim();
    if (line.startsWith('#tug-')) {
      section = line;
      continue;
    }
    if (section === '#tug-addresses') {
      const match = /^\d+:\s+(\S+)\s+inet6?\s+([0-9a-fA-F.:]+)\//.exec(line);
      if (!match || isIP(match[2]) === 0 || CONTAINER_INTERFACE.test(match[1])) continue;
      const address = normalizeIp(match[2]);
      if (addresses.some((a) => a.address === address)) continue;
      addresses.push({ interface: match[1], address, private: !isPublicAddress(address) });
    } else if (section === '#tug-resolved' && isIP(line) !== 0) {
      const address = normalizeIp(line);
      if (!resolved.includes(address)) resolved.push(address);
    }
  }
  addresses.sort((a, b) => Number(b.private) - Number(a.private));
  return { addresses, resolved };
}

export type BindingChoice =
  | {
      kind: 'chosen';
      bindings: ControlBinding[];
      /** Why these: `--bind`/`controlBind`, kept from the running control, or the control URL's address. */
      source: 'bind' | 'kept' | 'url';
      /** True when any binding is reachable from the internet (a public IP or a wildcard). */
      public: boolean;
    }
  | {
      /** The control URL names no address on the host (NAT, a load balancer, a tunnel): someone has to choose. */
      kind: 'ask';
      candidates: HostAddress[];
    };

export interface BindingInput {
  controlUrl: string;
  port: number;
  /** `--bind`, else `controlBind` from the config. */
  explicit: string[];
  /** The binding of the control already on the host, when there is one. */
  existing?: { bindings: ControlBinding[]; controlUrl: string };
  probe: HostProbe;
}

const isPublicBinding = (b: ControlBinding): boolean => !b.hostIp || isPublicAddress(b.hostIp);

/** The bindings `control setup` uses, or the menu it must offer. Throws for a `--bind` address the host does not have. */
export function chooseControlBindings(input: BindingInput): BindingChoice {
  const { port, probe } = input;
  const own = new Set(probe.addresses.map((a) => a.address));
  if (input.explicit.length) {
    const ips = [...new Set(input.explicit.map(normalizeIp))];
    for (const ip of ips) {
      if (isIP(ip) === 0)
        throw new Error(
          `--bind ${ip} is not an IP address; give an address of the control host, or 0.0.0.0 to publish on every interface`,
        );
      if (!isWildcard(ip) && !isLoopback(ip) && own.size && !own.has(ip))
        throw new Error(
          `--bind ${ip} is not an address of the control host (it has ${[...own].join(', ')}); Docker could not bind it`,
        );
    }
    if (ips.length > 1 && ips.some(isWildcard) && ips.some((ip) => !isWildcard(ip)))
      throw new Error(
        `--bind ${ips.join(',')} mixes a wildcard with specific addresses; the wildcard already covers every interface`,
      );
    const bindings = ips.map((hostIp) => ({ port, hostIp }));
    return { kind: 'chosen', bindings, source: 'bind', public: bindings.some(isPublicBinding) };
  }
  const host = urlHost(input.controlUrl);
  const existing = input.existing;
  // A rerun keeps a binding someone chose, while the host still has its address. An all-interfaces binding from before
  // setup chose one is not a choice, so it is chosen again.
  if (
    existing?.bindings.length &&
    existing.bindings.every(
      (b) =>
        b.hostIp &&
        (isWildcard(b.hostIp) ||
          isLoopback(normalizeIp(b.hostIp)) ||
          !own.size ||
          own.has(normalizeIp(b.hostIp))),
    ) &&
    urlHost(existing.controlUrl) === host
  ) {
    const bindings = [...new Set(existing.bindings.map((b) => normalizeIp(b.hostIp!)))].map(
      (hostIp) => ({ port, hostIp }),
    );
    return { kind: 'chosen', bindings, source: 'kept', public: bindings.some(isPublicBinding) };
  }
  const targets = isIP(host) !== 0 ? [host] : probe.resolved;
  const matches = targets.filter((ip) => own.has(ip));
  if (matches.length) {
    const bindings = matches.map((hostIp) => ({ port, hostIp }));
    return { kind: 'chosen', bindings, source: 'url', public: bindings.some(isPublicBinding) };
  }
  return { kind: 'ask', candidates: probe.addresses };
}

/** The menu label for publishing on every interface: always last, never the default. */
export const ALL_INTERFACES_LABEL =
  'all interfaces (0.0.0.0): anyone who can reach the host on this port, including the internet';

export function candidateLabel(candidate: HostAddress): string {
  return `${candidate.address} (${candidate.interface}, ${candidate.private ? 'private' : 'public'})`;
}

/** Why setup cannot pick an address by itself, with the flags that settle it; used without a terminal. */
export function noBindingMessage(controlUrl: string, candidates: HostAddress[]): string {
  const host = urlHost(controlUrl);
  const suggestion = candidates.find((c) => c.private)?.address ?? candidates[0]?.address;
  return [
    `the control URL ${controlUrl} names no address of the control host (${host} is not on any of its interfaces${candidates.length ? `; it has ${candidates.map(candidateLabel).join(', ')}` : ', and it did not list its addresses'}), so setup will not guess where control listens.`,
    `Pass --bind ${suggestion ?? '<address>'} to listen on one address (behind NAT, the address the public IP forwards to), or --bind 0.0.0.0 to publish on every interface.`,
  ].join(' ');
}

/** The plan line for a set of bindings, saying plainly when control is public. */
export function describeBindings(
  bindings: ControlBinding[],
  format: (b: ControlBinding) => string,
): string {
  const exposed = bindings.some(isPublicBinding);
  return `${bindings.map(format).join(', ')}${exposed ? ' (reachable from the internet unless a firewall blocks it)' : ' (private)'}`;
}

export { isPublicBinding };
