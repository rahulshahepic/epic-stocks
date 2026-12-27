#!/bin/sh
set -eu

handoff=/var/lib/epic-stocks-railway-restore
case "${1:-}" in
  serve|challenge|restore)
    [ "${RAILWAY_VOLUME_MOUNT_PATH:-}" = "$handoff" ] && [ -d "$handoff" ] && [ ! -L "$handoff" ] || {
      echo "An owner-only Railway restore volume is required" >&2
      exit 1
    }
    chown postgres:postgres "$handoff"
    chmod 0700 "$handoff"
    ;;
esac

exec gosu postgres /opt/restore/bin/python -m railway_production_restore "$@"
