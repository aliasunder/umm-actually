FROM debian:13-slim

# Each release build passes a new date, which refreshes the packages below
ARG APT_UPGRADE_DATE
RUN apt-get update && apt-get upgrade -y && rm -rf /var/lib/apt/lists/*

COPY dist/backup /app/backup
CMD ["/app/backup/run-backup.sh"]
