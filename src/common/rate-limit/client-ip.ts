import { isIPv6 } from 'node:net';

export interface ClientNetwork {
  /** One connection: an IPv4 address, or the /64 that an IPv6 connection usually holds. */
  near: string;
  /** IPv6 only: the /48 a customer can hold at most, with 65,536 different /64s in it. */
  wide?: string;
}

/** What to count tries by. Counting single IPv6 addresses would give everybody endless tries. */
export function clientNetwork(ip: string): ClientNetwork {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  if (mapped) return { near: mapped[1] };
  if (!isIPv6(ip)) return { near: ip };
  const [head, tail] = ip.split('%')[0].split('::');
  const start = head ? head.split(':') : [];
  const end = tail ? tail.split(':') : [];
  const missing = tail === undefined ? 0 : 8 - start.length - end.length;
  const groups = [...start, ...Array<string>(Math.max(missing, 0)).fill('0'), ...end].map((g) =>
    parseInt(g, 16).toString(16),
  );
  return { near: `${groups.slice(0, 4).join(':')}::/64`, wide: `${groups.slice(0, 3).join(':')}::/48` };
}
