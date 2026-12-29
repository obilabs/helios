/**
 * The address of the AI model server.
 *
 * The AI settings let an administrator point Helios at their own
 * OpenAI-compatible server (often a self-hosted Ollama on the local network),
 * so destinations cannot be allowlisted. What is enforced:
 *   - http or https only;
 *   - no credentials embedded in the URL;
 *   - not a link-local address and not one of the addresses or names a hosting
 *     platform keeps for itself (instance metadata).
 * Loopback and private network addresses are allowed: that is where a
 * self-hosted model server usually is.
 *
 * The rule is about where Helios connects, so a host name is resolved and
 * every address it resolves to is checked: when the settings are saved
 * (checkLlmEndpoint) and, on the connection itself, at every use
 * (lib/model-server.ts).
 */

import dns, { type LookupAddress } from 'node:dns';
import net from 'node:net';
import { trimTrailing } from '../utils/strings.js';

/** An address the settings may not hold. The message is for the administrator. */
export class LlmEndpointError extends Error {}

/** Every address a host name resolves to. */
export type HostResolver = (hostname: string) => Promise<LookupAddress[]>;

/** The server's own resolver: DNS and the hosts file. */
export const systemResolver: HostResolver = (hostname) =>
  new Promise((resolve, reject) => {
    dns.lookup(hostname, { all: true }, (error, addresses) => (error ? reject(error) : resolve(addresses)));
  });

const METADATA_HOSTS = new Set([
  'metadata.google.internal',
  'metadata.goog',
  'metadata',
  'instance-data',
  'instance-data.ec2.internal',
]);

/** Link-local, and the addresses hosting platforms keep for instance metadata. */
const NOT_ALLOWED = new net.BlockList();
NOT_ALLOWED.addSubnet('169.254.0.0', 16, 'ipv4');
for (const address of ['100.100.100.200', '168.63.129.16', '192.0.0.192']) NOT_ALLOWED.addAddress(address, 'ipv4');
NOT_ALLOWED.addSubnet('fe80::', 10, 'ipv6');
NOT_ALLOWED.addSubnet('fd00:ec2::', 32, 'ipv6');
for (const address of ['fd00:a9fe:a9fe::1', 'fd20:ce::254', 'fd00:42::42', 'fd00:c1::a9fe:a9fe']) NOT_ALLOWED.addAddress(address, 'ipv6');
// The local-use IPv6 to IPv4 translation prefix: which IPv4 address is meant
// depends on the network, so it cannot be checked.
NOT_ALLOWED.addSubnet('64:ff9b:1::', 48, 'ipv6');

/**
 * Ports that belong to other protocols (mail, file sharing, chat): the list in
 * the Fetch standard, which Node's http module does not apply itself.
 */
const OTHER_PROTOCOL_PORTS = new Set([
  1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95, 101, 102, 103, 104, 109, 110, 111,
  113, 115, 117, 119, 123, 135, 137, 139, 143, 161, 179, 389, 427, 465, 512, 513, 514, 515, 526, 530, 531, 532, 540, 548,
  554, 556, 563, 587, 601, 636, 989, 990, 993, 995, 1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665,
  6666, 6667, 6668, 6669, 6679, 6697, 10080,
]);

const USE_THE_SERVERS_OWN =
  'Link-local addresses and the addresses a hosting platform keeps for itself cannot be used. Enter the address of the model server itself.';
const ADDRESS_NOT_ALLOWED = `This address is not allowed. ${USE_THE_SERVERS_OWN}`;

/** The eight 16-bit groups of an IPv6 address. */
function ipv6Groups(address: string): number[] {
  // URL writes every form (including a dotted IPv4 tail) as hex groups.
  const [head, tail] = new URL(`http://[${address}]`).hostname.slice(1, -1).split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  return [...left, ...Array<string>(8 - left.length - right.length).fill('0'), ...right].map((g) => parseInt(g, 16));
}

/** The IPv4 address an IPv6 address stands for, or null: mapped, compatible, translated, NAT64 and 6to4. */
function ipv4Inside(address: string): string | null {
  const g = ipv6Groups(address);
  const dotted = (high: number, low: number) => [high >> 8, high & 255, low >> 8, low & 255].join('.');
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0) return dotted(g[6], g[7]);
  if (g[0] === 0x64 && g[1] === 0xff9b) return dotted(g[6], g[7]);
  if (g[0] === 0x2002) return dotted(g[1], g[2]);
  return null;
}

/** Whether Helios may connect to this IP address for the model server. */
export function isAllowedAddress(address: string): boolean {
  const ip = address.split('%')[0]; // without an interface name (fe80::1%eth0)
  if (net.isIPv4(ip)) return !NOT_ALLOWED.check(ip, 'ipv4');
  if (!net.isIPv6(ip)) return false;
  if (NOT_ALLOWED.check(ip, 'ipv6')) return false;
  const inside = ipv4Inside(ip);
  return inside === null || !NOT_ALLOWED.check(inside, 'ipv4');
}

/** A URL's host as the network layer takes it: IPv6 without brackets. */
export function hostOf(url: URL): string {
  return url.hostname.replace(/^\[|\]$/g, '');
}

/**
 * The addresses to connect to for `host`: all of them allowed, or
 * LlmEndpointError. An IP address is checked as it is and not looked up.
 */
export async function allowedAddresses(host: string, resolve: HostResolver = systemResolver): Promise<LookupAddress[]> {
  const family = net.isIP(host);
  const addresses = family ? [{ address: host, family }] : await resolve(host);
  if (!addresses.every(({ address }) => isAllowedAddress(address))) {
    throw new LlmEndpointError(
      family ? ADDRESS_NOT_ALLOWED : `${host} resolves to an address that is not allowed. ${USE_THE_SERVERS_OWN}`
    );
  }
  return addresses;
}

/**
 * What the address itself says: returns the endpoint without a trailing slash,
 * or throws LlmEndpointError. The name is not looked up here.
 */
export function validateLlmEndpoint(raw: unknown): string {
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw new LlmEndpointError('Endpoint URL is required');
  }
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new LlmEndpointError('Endpoint must be a valid URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new LlmEndpointError('Endpoint must use http or https');
  }
  if (url.username || url.password) {
    throw new LlmEndpointError('Endpoint must not contain credentials; use the API key field');
  }
  // The URL parser has already turned the numeric forms of an IPv4 address
  // (decimal, hex, octal, short) into the usual one.
  const host = hostOf(url);
  if (net.isIP(host) ? !isAllowedAddress(host) : METADATA_HOSTS.has(trimTrailing(host.toLowerCase(), '.'))) {
    throw new LlmEndpointError(ADDRESS_NOT_ALLOWED);
  }
  if (OTHER_PROTOCOL_PORTS.has(Number(url.port))) {
    throw new LlmEndpointError(`Port ${url.port} belongs to another kind of service. Enter the port the model server listens on.`);
  }
  return trimTrailing(`${url.origin}${url.pathname}`, '/');
}

const SAVE_LOOKUP_MS = 5_000;

/**
 * validateLlmEndpoint, and the addresses the host resolves to now. For saving:
 * a name that does not resolve (the model server or its DNS may be down) is
 * accepted, because every use checks the address again.
 */
export async function checkLlmEndpoint(raw: unknown, resolve: HostResolver = systemResolver): Promise<string> {
  const endpoint = validateLlmEndpoint(raw);
  let timer: NodeJS.Timeout | undefined;
  const slow = new Promise<void>((done) => { timer = setTimeout(done, SAVE_LOOKUP_MS); });
  try {
    await Promise.race([allowedAddresses(hostOf(new URL(endpoint)), resolve), slow]);
  } catch (error) {
    if (error instanceof LlmEndpointError) throw error;
  } finally {
    clearTimeout(timer);
  }
  return endpoint;
}

/**
 * The base address chat requests are sent to.
 *
 * OpenAI-compatible servers serve chat under `/v1` (Ollama, LM Studio, vLLM and
 * OpenAI itself). An address with no path, such as `http://host:11434`, is what
 * an administrator copies from the model server; model discovery accepts it, so
 * the chat address must too. Anything with a path is left as given.
 */
export function chatBaseUrl(validatedEndpoint: string): string {
  const url = new URL(validatedEndpoint);
  return url.pathname === '' || url.pathname === '/' ? `${url.origin}/v1` : validatedEndpoint;
}
