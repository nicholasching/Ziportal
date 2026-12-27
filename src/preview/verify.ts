import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';

export const PREVIEW_HEADER = 'X-Ziportal-Preview';
export const PREVIEW_VERSION = 1;

export interface PreviewEndpoint {
  url: string;
  token: string;
  version: number;
}

function unbracket(host: string): string {
  return host.replace(/^\[|\]$/g, '');
}

function tailnet(host: string): boolean {
  if (isIP(host) === 4) {
    const [a, b] = host.split('.').map(Number);
    return a === 100 && b >= 64 && b <= 127;
  }
  return isIP(host) === 6 && !host.includes('%') && host.toLowerCase().startsWith('fd7a:115c:a1e0:');
}

export function privateAddress(host: string): boolean {
  return (isIP(host) === 4 && host.startsWith('127.')) || host === '::1' || tailnet(host);
}

type ResolveHost = (host: string) => Promise<readonly string[]>;

const systemAddresses: ResolveHost = async (host) =>
  (await lookup(host, { all: true })).map((result) => result.address);

async function confirmed(host: string, candidate: string, resolve: ResolveHost): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const addresses = await Promise.race([
      resolve(host),
      new Promise<string[]>((accept) => {
        timer = setTimeout(() => accept([]), 5000).unref();
      }),
    ]);
    if (!addresses.every(tailnet)) return false;
    return addresses.some((address) => {
      const canonical =
        isIP(address) === 6 ? unbracket(new URL('http://[' + address + ']').hostname) : address;
      return canonical === candidate;
    });
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

function originOnly(value: string): URL {
  if (typeof value === 'string') {
    const url = URL.parse(value);
    if (url && (value === url.origin || value === url.origin + '/')) return url;
  }
  throw new Error('Unexpected preview address.');
}

/** Authenticate the literal destination before installing any browser request headers.
 * A local host chooses its own bind. A peer must match the paired coordinator, including
 * its system resolver's current tailnet addresses for HTTPS MagicDNS names.
 */
export async function verifyPreviewEndpoint(
  endpoint: PreviewEndpoint,
  coordinator?: string,
  resolve: ResolveHost = systemAddresses,
): Promise<string> {
  if (
    endpoint?.version !== PREVIEW_VERSION ||
    typeof endpoint.token !== 'string' ||
    !/^[a-zA-Z0-9_-]{43}$/.test(endpoint.token)
  ) {
    throw new Error('Incompatible preview source.');
  }
  const url = originOnly(endpoint.url);
  const candidate = unbracket(url.hostname);
  if (url.protocol !== 'http:' || Number(url.port) <= 0 || !privateAddress(candidate)) {
    throw new Error('Unexpected preview address.');
  }
  if (coordinator === undefined) return url.origin;

  const authority = originOnly(coordinator);
  const host = unbracket(authority.hostname);
  if (authority.protocol === 'http:' || authority.protocol === 'https:') {
    if (host === candidate) return url.origin;
    if (host === 'localhost' && (candidate === '127.0.0.1' || candidate === '::1')) return url.origin;
    if (
      authority.protocol === 'https:' &&
      tailnet(candidate) &&
      /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+ts\.net$/.test(host) &&
      (await confirmed(host, candidate, resolve))
    )
      return url.origin;
  }
  throw new Error('Preview source does not match the paired coordinator.');
}
