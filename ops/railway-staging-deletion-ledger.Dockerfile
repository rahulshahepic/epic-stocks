FROM python:3.12-slim

WORKDIR /app
COPY ops/backup_database.py ops/recovery_ledger.py ops/railway_deletion_ledger.py \
     ops/staging_backup_migration.py ops/railway_staging_rehearsal.py ./
COPY backend/services/backup_protocol.py backend/services/tombstone_protocol.py ./services/

USER 1000:1000
EXPOSE 8080
CMD ["python", "-u", "railway_deletion_ledger.py"]
