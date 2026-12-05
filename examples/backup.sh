#!/usr/bin/env bash
# Copies Folio's data to a backup folder: a consistent copy of the database, the stored files, and
# the secret files. Run it from cron or a systemd timer, as the user that owns the data folder.
#
#   examples/backup.sh DATA_DIR BACKUP_DIR
#
#   DATA_DIR    Folio's data folder (FOLIO_DATA; by default ~/.local/share/folio)
#   BACKUP_DIR  where the copy goes; made if missing, mode 700
#
# Needs sqlite3 and rsync.
#
# - The database is open in WAL mode while Folio runs, so it is copied with SQLite's online
#   .backup, never rsync, and checked before it replaces anything.
# - The newest copy is folio.db; one dated copy per day is kept for DAYS days, so a bad night does
#   not overwrite the last good one.
# - Files are content-addressed and never change, so blobs/ and import/ are copied with no
#   --delete: a file Folio purges stays in the backup, and an empty source cannot erase it.
#   The database is copied first, so every file it names is already on disk when files are copied.
# - token-secret signs the links to pages; id-secret derives the ids under which people's private
#   page data is stored. Without id-secret, a restored database cannot find that data again
#   (it is orphaned, not readable by anyone), so the secret files are copied with the database. They are
#   secrets: keep BACKUP_DIR as private as DATA_DIR. If you set FOLIO_TOKEN_SECRET,
#   FOLIO_ID_SECRET or FOLIO_MODEL_SECRET in the environment instead of using the files, keep those
#   values somewhere safe yourself; this script cannot see them.
# - model-secrets.key seals the model API keys saved in the database; without it they must be entered again.
set -euo pipefail
umask 077   # the data folder is private (mode 700); so is its copy

DAYS=14

[[ $# == 2 ]] || { echo "usage: backup.sh DATA_DIR BACKUP_DIR" >&2; exit 2; }
DATA=${1%/}
DEST=${2%/}
# The folders are put inside a quoted SQLite command below, where a single quote would end the quote.
case "$DATA$DEST" in
  *\'*) echo "folio-backup: a folder name must not contain a single quote" >&2; exit 2 ;;
esac

[[ -s $DATA/folio.db ]] || { echo "folio-backup: no database at $DATA/folio.db" >&2; exit 1; }
[[ -d $DATA/blobs ]] || { echo "folio-backup: no blobs/ in $DATA" >&2; exit 1; }
mkdir -p "$DEST/daily"
chmod 700 "$DEST"

tmp="$DEST/.folio.db.partial"
rm -f "$tmp"
sqlite3 "$DATA/folio.db" ".backup '$tmp'"
check=$(sqlite3 "$tmp" "PRAGMA quick_check;")
if [[ $check != ok ]]; then
  rm -f "$tmp"
  echo "folio-backup: the copied database failed quick_check: $check" >&2
  exit 1
fi
cp "$tmp" "$DEST/daily/folio-$(date +%F).db"
mv "$tmp" "$DEST/folio.db"
find "$DEST/daily" -name 'folio-*.db' -mtime +"$DAYS" -delete

rsync -a "$DATA/blobs/" "$DEST/blobs/"
if [[ -d $DATA/import ]]; then rsync -a "$DATA/import/" "$DEST/import/"; fi

for secret in token-secret id-secret model-secrets.key; do
  if [[ -f $DATA/$secret ]]; then
    cp "$DATA/$secret" "$DEST/$secret"
    chmod 600 "$DEST/$secret"
  else
    echo "folio-backup: no $secret in $DATA (fine if it comes from the environment; then back it up yourself)" >&2
  fi
done

echo "folio-backup: $(du -sh "$DEST" | cut -f1) in $DEST"
