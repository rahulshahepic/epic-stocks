FROM postgres:18-trixie

RUN apt-get update \
    && apt-get install -y --no-install-recommends age ca-certificates python3 \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY ops/backup_database.py ops/railway_production_backup.py ops/railway_backup_archive.py ops/railway_backup_status.py ops/staging_backup_migration.py \
     ops/railway_staging_rehearsal.py ./
COPY backend/services/backup_protocol.py backend/services/operational_heartbeat.py ./services/

USER postgres
ENTRYPOINT []
CMD ["python3", "-u", "railway_production_backup.py"]
