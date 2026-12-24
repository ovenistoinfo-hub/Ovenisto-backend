import { createHash, randomBytes } from 'crypto';
import { prisma } from '../../config/database.js';
import { getIO } from '../../socket.js';
import { ApiError } from '../../utils/ApiError.js';
import { logActivity } from '../users/user.activity.js';
import { isOnNetwork, ruleApplies, withinGrace, FRESH_MS, GRACE_MS, type NetworkRule } from './network.rules.js';

/** The staff app shows its "Connect to the restaurant Wi-Fi" screen on this code, and keeps the session. */
export const OFF_NETWORK = 'OFF_BRANCH_NETWORK';
export const offNetworkError = () =>
  new ApiError('Connect to the restaurant Wi-Fi to use Ovenisto.', 403, true, undefined, OFF_NETWORK);

// `authenticate` asks on every request, so a branch's rule is read at most every 15 s. A change here clears it at once.
const RULE_TTL_MS = 15_000;
const rules = new Map<string, { at: number; rule: NetworkRule | null }>();

async function branchRule(outletId: string): Promise<NetworkRule | null> {
  const hit = rules.get(outletId);
  if (hit && Date.now() - hit.at < RULE_TTL_MS) return hit.rule;
  const rule = await prisma.branchNetwork.findUnique({ where: { outletId }, select: { enabled: true, ip: true } });
  rules.set(outletId, { at: Date.now(), rule });
  return rule;
}

// When each session (by its token, so one person's phone at home can't live off their till) last came from the branch.
// In memory: a restart only ends the grace early.
const lastOk = new Map<string, number>();
const sessionKey = (token: string) => token.slice(-43);

/** True when the caller is away from the branch, so only `openAnywhere` routes may answer. Pass `token` for a signed-in session; a new sign-in gets no grace. */
export async function isOffNetwork(who: { role: string; outletId?: string | null }, address: string | null, token?: string): Promise<boolean> {
  if (!who.outletId || !ruleApplies(who.role, who.outletId, { enabled: true, ip: null })) return false;
  const rule = await branchRule(who.outletId);
  if (!rule || !ruleApplies(who.role, who.outletId, rule)) return false;
  const now = Date.now();
  if (isOnNetwork(rule, address)) {
    if (token) {
      if (lastOk.size > 2000) for (const [k, at] of lastOk) if (now - at > GRACE_MS) lastOk.delete(k);
      lastOk.set(sessionKey(token), now);
    }
    return false;
  }
  return !(token && withinGrace(lastOk.get(sessionKey(token)), now));
}

export async function getNetwork(outletId: string, address: string | null) {
  const row = await prisma.branchNetwork.findUnique({ where: { outletId } });
  return {
    outletId,
    enabled: row?.enabled ?? false,
    deviceName: row?.deviceName ?? null,
    address: row?.ip ?? null,
    lastSeenAt: row?.ipSeenAt ?? null,
    yourAddress: address,
  };
}

const hash = (token: string) => createHash('sha256').update(token).digest('hex');
interface Actor { id: string; name: string }

/** Makes the caller's computer the branch computer (replacing the old one) and returns the secret it keeps. */
export async function registerDevice(outletId: string, name: string, address: string | null, actor: Actor): Promise<string> {
  if (!address) throw ApiError.badRequest("This computer's internet address could not be read");
  if (!(await prisma.outlet.findUnique({ where: { id: outletId }, select: { id: true } }))) throw ApiError.notFound('Outlet not found');
  const token = randomBytes(32).toString('hex');
  const data = { deviceHash: hash(token), deviceName: name, ip: address, ipSeenAt: new Date() };
  await prisma.$transaction([
    prisma.branchNetwork.upsert({ where: { outletId }, create: { outletId, ...data }, update: data }),
    logActivity(prisma, { outletId, actorId: actor.id, actorName: actor.name, action: 'network_device', summary: `Made "${name}" the branch computer` }),
  ]);
  rules.delete(outletId);
  return token;
}

export async function setEnabled(outletId: string, enabled: boolean, actor: Actor): Promise<void> {
  const row = await prisma.branchNetwork.findUnique({ where: { outletId } });
  if (enabled && (!row?.ip || !row.ipSeenAt || Date.now() - row.ipSeenAt.getTime() > FRESH_MS)) {
    throw ApiError.badRequest(row?.deviceHash
      ? 'The branch computer has not reported in the last 15 minutes. Open Ovenisto on it first.'
      : 'Choose the branch computer first');
  }
  if (!row || row.enabled === enabled) return;
  await prisma.$transaction([
    prisma.branchNetwork.update({ where: { outletId }, data: { enabled } }),
    logActivity(prisma, {
      outletId, actorId: actor.id, actorName: actor.name, action: 'network_rule',
      summary: enabled ? 'Staff can work only on the branch Wi-Fi' : 'Staff can work from anywhere',
    }),
  ]);
  rules.delete(outletId);
  if (enabled) recheckSockets(outletId);
}

/** Drops the branch's live connections. The app reconnects by itself, and socketAuth then refuses anyone off the Wi-Fi. */
function recheckSockets(outletId: string) {
  const io = getIO();
  for (const id of io?.sockets.adapter.rooms.get(`outlet:${outletId}`) ?? []) io?.sockets.sockets.get(id)?.conn.close();
}

/** The branch computer reporting its address. False = it is no longer the branch computer. */
export async function reportAddress(token: string, address: string | null): Promise<boolean> {
  const row = await prisma.branchNetwork.findUnique({ where: { deviceHash: hash(token) } });
  if (!row) return false;
  if (!address) return true;
  const changed = row.ip !== address;
  // An unchanged address is written at most every 3 minutes, however many tabs report it.
  if (!changed && row.ipSeenAt && Date.now() - row.ipSeenAt.getTime() < 3 * 60_000) return true;
  await prisma.branchNetwork.update({ where: { outletId: row.outletId }, data: { ip: address, ipSeenAt: new Date() } });
  if (changed) {
    rules.delete(row.outletId);
    await logActivity(prisma, {
      outletId: row.outletId, actorId: null, actorName: row.deviceName ?? 'Branch computer', action: 'network_address',
      summary: 'The branch internet address changed',
    });
  }
  return true;
}
