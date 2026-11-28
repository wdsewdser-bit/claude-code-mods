// The two TTLs keepalive-net.ts needs for a gap between two requests. Kept
// apart from the script so the mod's tests can load it.
import type { Ttl } from '../hooks/lib/pricing.ts'

// Whether the cache expired over the gap, and when the keeper would have
// fired, follow the TTL the earlier request wrote its cache under. The rebuild
// after the gap is priced at the TTL the next request itself wrote. Each falls
// back on the other; with neither known, 5m.
export const gapTtls = (
  before: Ttl | null,
  next: Ttl | null,
): { expiry: Ttl; write: Ttl; defaulted: boolean } => {
  const expiry = before ?? next
  if (expiry === null) return { expiry: '5m', write: '5m', defaulted: true }

  return { expiry, write: next ?? expiry, defaulted: false }
}
