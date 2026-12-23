/**
 * "Staff sign in only on the branch's own Wi-Fi" (client, 2026-12-23): the pure rules.
 * Everyone on one Wi-Fi reaches the server from the same internet address. One computer at the branch, registered by an
 * Admin, keeps telling the server that address (network.service.ts), so no static IP is needed.
 */
import { isIP } from 'net';

/** Never blocked: the owner and the branch Admin must be able to fix a wrong setup, and riders work outside. */
const EXEMPT_ROLES = ['Super Admin', 'Admin', 'Rider'];

/** Signed-in staff keep working this long after their last request from the right address, e.g. while the line restarts. */
export const GRACE_MS = 5 * 60_000;
/** The branch computer must have reported this recently before the rule can be switched on. */
export const FRESH_MS = 15 * 60_000;

export interface NetworkRule { enabled: boolean; ip: string | null }

/**
 * One form per connection: IPv4 as it is, IPv6 cut to its /64 (each device on a Wi-Fi has its own last half).
 * Null for anything that isn't an address.
 */
export function networkKey(raw: string | null | undefined): string | null {
  const ip = (raw ?? '').trim().replace(/^::ffff:(?=\d+\.)/i, '');
  const v = isIP(ip);
  if (v === 4) return ip;
  if (v !== 6) return null;
  const [head, tail] = ip.toLowerCase().split('%')[0].split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const groups = tail === undefined ? left : [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right];
  return `${groups.slice(0, 4).map((g) => parseInt(g, 16).toString(16)).join(':')}::/64`;
}

/**
 * The caller's own address. Railway puts it in X-Real-IP. Express's req.ip is Railway's proxy there and changes between
 * requests, so it is only the fallback for a local server.
 */
export function callerAddress(headers: Record<string, string | string[] | undefined>, fallback?: string): string | null {
  const real = headers['x-real-ip'];
  return networkKey(typeof real === 'string' ? real : fallback);
}

export const ruleApplies = (role: string, outletId: string | null | undefined, rule: NetworkRule | null): boolean =>
  !!outletId && !EXEMPT_ROLES.includes(role) && !!rule?.enabled;

export const isOnNetwork = (rule: NetworkRule, address: string | null): boolean => !!address && address === rule.ip;

export const withinGrace = (lastOk: number | undefined, now: number): boolean => lastOk !== undefined && now - lastOk < GRACE_MS;
