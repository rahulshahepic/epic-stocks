FROM postgres:18-trixie

RUN apt-get update && apt-get install -y --no-install-recommends age ca-certificates openssl python3 python3-venv \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY backend/requirements.txt .
RUN python3 -m venv /opt/restore && /opt/restore/bin/pip install --no-cache-dir -r requirements.txt
COPY backend/ .
COPY ops/backup_database.py ops/railway_backup_archive.py ops/recovery_ledger.py ops/recovery_worker.py \
    ops/railway_staging_rehearsal.py ops/staging_backup_migration.py ops/railway_production_restore.py \
    ops/railway_restore_mailbox.py ops/railway_production_final_import.py ./
RUN install -d -o postgres -g postgres -m 0700 /var/lib/epic-stocks-railway-restore
COPY --chmod=0755 ops/railway-production-restore-entrypoint.sh /usr/local/bin/epic-restore-entrypoint
ENTRYPOINT ["/usr/local/bin/epic-restore-entrypoint"]
CMD ["--help"]
