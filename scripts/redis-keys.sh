#!/bin/sh
# Lists the cache keys with TTL and size. Runs inside the Redis container (`make redis-keys`), so it only
# needs redis-cli. PATTERN filters the keys (default: all). SCAN instead of KEYS: it never blocks Redis.
pattern="${PATTERN:-*}"

redis-cli --scan --pattern "$pattern" | sort | while read -r key; do
  printf '%-50s ttl=%ss bytes=%s\n' "$key" "$(redis-cli TTL "$key")" "$(redis-cli STRLEN "$key")"
done

memory=$(redis-cli INFO memory | grep '^used_memory_human:' | cut -d: -f2 | tr -d '\r')
echo "total: $(redis-cli DBSIZE) keys, memória usada: $memory"
