FROM postgres:18-trixie

RUN apt-get update \
    && apt-get install -y --no-install-recommends age ca-certificates curl python3 \
    && rm -rf /var/lib/apt/lists/*

COPY ops/railway_staging_rehearsal.py ops/staging_backup_migration.py /usr/local/lib/
USER postgres
ENTRYPOINT []
CMD ["sh", "-ec", "python3 -u /usr/local/lib/railway_staging_rehearsal.py import; exec sleep 1200"]
