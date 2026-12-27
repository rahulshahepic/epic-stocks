#!/usr/bin/env bash
# Installs the nightly off-site backup. Storage settings arrive as BACKUP_* environment
# variables from the Deploy workflow; with none set the timer still runs and reports
# "unconfigured" to diagnostics instead of silently doing nothing.
set -euo pipefail

backup_env=${1:?Pass staging or production}
deploy_path=${2:?Pass the deploy path}
case "$backup_env" in
  staging|production) ;;
  *) echo "Unsupported backup environment" >&2; exit 1 ;;
esac
case "$deploy_path" in
  /*) ;;
  *) echo "Deploy path must be absolute" >&2; exit 1 ;;
esac
if [[ "$deploy_path" =~ [^A-Za-z0-9/._-] ]]; then
  echo "Deploy path contains unsupported characters" >&2; exit 1
fi
for name in BACKUP_R2_ACCOUNT_ID BACKUP_BUCKET BACKUP_ACCESS_KEY_ID BACKUP_SECRET_ACCESS_KEY \
            BACKUP_AGE_RECIPIENT BACKUP_RETENTION_DAYS \
            RECOVERY_LEDGER_EPOCH RECOVERY_LEDGER_ACCOUNT_ID RECOVERY_LEDGER_BUCKET \
            RECOVERY_LEDGER_ACCESS_KEY_ID RECOVERY_LEDGER_SECRET_ACCESS_KEY \
            RAILWAY_REHEARSAL_WORKER_ID RAILWAY_STAGING_DEPLOY_TOKEN RAILWAY_PRODUCTION_RESTORE_RELAY_SECRET \
            RAILWAY_RESTORE_MAILBOX_ACCOUNT_ID RAILWAY_RESTORE_MAILBOX_BUCKET \
            RAILWAY_RESTORE_MAILBOX_ACCESS_KEY_ID RAILWAY_RESTORE_MAILBOX_SECRET_ACCESS_KEY; do
  value=${!name:-}
  if [[ "$value" == *$'\n'* || "$value" == *$'\r'* ]]; then
    echo "$name contains a line break" >&2; exit 1
  fi
done

script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
install -d -m 755 /usr/local/lib/epic-stocks
install -d -m 700 /etc/epic-stocks
install -d -m 700 -o 1000 -g 1000 /var/lib/epic-stocks-backup-config
install -d -m 755 /usr/local/lib/epic-stocks/services
install -m 644 "$script_dir/staging_backup_migration.py" "$script_dir/railway_staging_rehearsal.py" /usr/local/lib/epic-stocks/
install -m 644 "$script_dir/railway_backup_handoff.py" "$script_dir/railway_staging_cutover.py" /usr/local/lib/epic-stocks/
install -m 644 "$script_dir/../backend/services/backup_protocol.py" /usr/local/lib/epic-stocks/services/backup_protocol.py
install -m 644 "$script_dir/backup_database.py" /usr/local/lib/epic-stocks/backup_database.py
install -m 644 "$script_dir/recovery_worker.py" /usr/local/lib/epic-stocks/recovery_worker.py
install -m 644 "$script_dir/railway_restore_mailbox.py" /usr/local/lib/epic-stocks/railway_restore_mailbox.py
install -m 644 "$script_dir/../backend/services/recovery_protocol.py" /usr/local/lib/epic-stocks/services/recovery_protocol.py
install -m 644 "$script_dir/recovery_ledger.py" "$script_dir/recovery_cutover.py" /usr/local/lib/epic-stocks/
install -m 644 "$script_dir/../backend/services/tombstone_protocol.py" /usr/local/lib/epic-stocks/services/
install -d -m 755 /run/epic-stocks-ledger
install -d -m 755 /var/lib/epic-stocks-diagnostics
install -d -m 700 /var/lib/epic-stocks-recovery

config_file=$(mktemp)
unit_file=$(mktemp)
trap 'rm -f "$config_file" "$unit_file"' EXIT
chmod 600 "$config_file"
for name in BACKUP_R2_ACCOUNT_ID BACKUP_BUCKET BACKUP_ACCESS_KEY_ID BACKUP_SECRET_ACCESS_KEY \
            BACKUP_AGE_RECIPIENT BACKUP_RETENTION_DAYS \
            RECOVERY_LEDGER_EPOCH RECOVERY_LEDGER_ACCOUNT_ID RECOVERY_LEDGER_BUCKET \
            RECOVERY_LEDGER_ACCESS_KEY_ID RECOVERY_LEDGER_SECRET_ACCESS_KEY; do
  printf '%s=%s\n' "$name" "${!name:-}" >> "$config_file"
done
if [[ "$backup_env" == staging && -n "${RAILWAY_STAGING_DEPLOY_TOKEN:-}" ]]; then
  printf '%s\n' "RAILWAY_SOURCE_DEPLOY_PATH=$deploy_path" \
      "RAILWAY_REHEARSAL_WORKER_ID=${RAILWAY_REHEARSAL_WORKER_ID:-}" \
      "RAILWAY_STAGING_DEPLOY_TOKEN=$RAILWAY_STAGING_DEPLOY_TOKEN" >> "$config_file"
fi
if [[ "$backup_env" == production ]]; then
  for name in RAILWAY_PRODUCTION_RESTORE_RELAY_SECRET RAILWAY_RESTORE_MAILBOX_ACCOUNT_ID \
              RAILWAY_RESTORE_MAILBOX_BUCKET RAILWAY_RESTORE_MAILBOX_ACCESS_KEY_ID RAILWAY_RESTORE_MAILBOX_SECRET_ACCESS_KEY; do
    printf '%s=%s\n' "$name" "${!name:-}" >> "$config_file"
  done
fi
install -m 600 "$config_file" /etc/epic-stocks/backup.env

sed -e "s|@APP_ENV@|$backup_env|g" -e "s|@DEPLOY_PATH@|$deploy_path|g" \
  "$script_dir/systemd/epic-stocks-backup.service" > "$unit_file"
install -m 644 "$unit_file" /etc/systemd/system/epic-stocks-backup.service
install -m 644 "$script_dir/systemd/epic-stocks-backup.timer" /etc/systemd/system/epic-stocks-backup.timer
install -m 644 "$script_dir/systemd/epic-stocks-backup.path" /etc/systemd/system/epic-stocks-backup.path
sed -e "s|@APP_ENV@|$backup_env|g" \
  "$script_dir/systemd/epic-stocks-recovery.service" > "$unit_file"
install -m 644 "$unit_file" /etc/systemd/system/epic-stocks-recovery.service
install -m 644 "$script_dir/systemd/epic-stocks-recovery.timer" /etc/systemd/system/epic-stocks-recovery.timer
install -m 644 "$script_dir/systemd/epic-stocks-recovery.path" /etc/systemd/system/epic-stocks-recovery.path
sed "s|@APP_ENV@|$backup_env|g" "$script_dir/systemd/epic-stocks-ledger.service" > "$unit_file"
install -m 644 "$unit_file" /etc/systemd/system/epic-stocks-ledger.service
systemctl daemon-reload
if [ -n "${RECOVERY_LEDGER_EPOCH:-}" ]; then
  systemctl enable epic-stocks-ledger.service
  systemctl restart epic-stocks-ledger.service
fi
if ! command -v age >/dev/null 2>&1; then
  # Install before Admin can enable encryption later, with a bounded pre-deploy wait.
  timeout 120 bash -c 'export DEBIAN_FRONTEND=noninteractive
    apt-get install -y -q age >/dev/null || { apt-get update -q >/dev/null && apt-get install -y -q age >/dev/null; }'
fi
systemctl enable --now epic-stocks-recovery.timer
systemctl enable --now epic-stocks-recovery.path
if [[ "$backup_env" == staging &&
      ( ${RAILWAY_STAGING_VPS_STANDBY:-false} == true || -e /var/lib/epic-stocks-recovery/railway-source-hold ) ]]; then
  exit 0
fi
systemctl enable --now epic-stocks-backup.timer
systemctl enable --now epic-stocks-backup.path
# Until one backup has succeeded (first install, newly added credentials, a fix after a
# failure), take one now rather than waiting for the night, without delaying the deploy.
if ! grep -q '"last_result": "success"' /var/lib/epic-stocks-backup/status.json 2>/dev/null; then
  systemctl start --no-block epic-stocks-backup.service
fi
