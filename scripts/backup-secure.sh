#!/usr/bin/env bash
# backup-secure.sh — encrypted offline backup of the secure-pipeline data (A6).
#
# Creates/updates an AES-256 encrypted APFS sparse image on an EXTERNAL volume
# and mirrors the pipeline data dir (raw documents, encrypted token maps,
# de-identified outputs + redaction reports, custody logs) into it.
#
#   usage: backup-secure.sh <external-volume-or-dir> [data-dir]
#
#     <external-volume-or-dir>  e.g. /Volumes/WrongedBackupDisk (must NOT be
#                               on the boot disk — the script refuses)
#     [data-dir]                default: ~/Library/Application Support/WrongedSecurePipeline
#
# The image passphrase lives ONLY in the macOS Keychain
# (service wronged.secure-pipeline.backup-key, account wronged-pilot); it is
# created there on first run and is never printed, logged, or written to disk.
#
# ── FIRST-RUN NOTE (required for real disaster recovery) ────────────────────
# A backup you can only decrypt with THIS machine's Keychain does not survive
# the loss of this machine. After the first run, view both secrets ONCE and
# record them offline (paper, in a safe — never Doppler, never any cloud):
#   security find-generic-password -s wronged.secure-pipeline.backup-key -a wronged-pilot -w
#   security find-generic-password -s wronged.secure-pipeline.pii-key    -a wronged-pilot -w
#
# ── RESTORE PROCEDURE ───────────────────────────────────────────────────────
# 1. Connect the external disk on any Mac.
# 2. Passphrase: from the Keychain command above, or the offline paper record.
# 3. Attach the image (prompts for the passphrase):
#      hdiutil attach "/Volumes/<disk>/wronged-secure-backup.sparseimage"
# 4. Mirror the contents back:
#      rsync -a "/Volumes/WrongedSecureBackup/data/" \
#        "$HOME/Library/Application Support/WrongedSecurePipeline/"
# 5. Token maps (token-map.<case>.wsp1) additionally require the PII key.
#    Restore it into the Keychain from the offline record (interactive prompt,
#    paste the 64-hex-char key when asked — nothing lands in shell history):
#      security add-generic-password -s wronged.secure-pipeline.pii-key \
#        -a wronged-pilot -U -w
# 6. Detach: hdiutil detach /Volumes/WrongedSecureBackup
# ─────────────────────────────────────────────────────────────────────────────
set -euo pipefail

IMAGE_NAME="wronged-secure-backup.sparseimage"
VOLNAME="WrongedSecureBackup"
KEYCHAIN_SERVICE="wronged.secure-pipeline.backup-key"
KEYCHAIN_ACCOUNT="wronged-pilot"
IMAGE_SIZE="100g" # logical cap; sparse image only occupies what it stores

TARGET="${1:-}"
DATA_DIR="${2:-$HOME/Library/Application Support/WrongedSecurePipeline}"

if [[ -z "$TARGET" ]]; then
  echo "usage: backup-secure.sh <external-volume-or-dir> [data-dir]" >&2
  exit 2
fi
[[ -d "$TARGET" ]] || { echo "refusing: target does not exist: $TARGET" >&2; exit 2; }
[[ -d "$DATA_DIR" ]] || { echo "refusing: data dir does not exist: $DATA_DIR" >&2; exit 2; }

# ── refuse the boot disk ─────────────────────────────────────────────────────
# Compare the PHYSICAL whole disk backing the target with the one backing "/".
# Comparing devices alone is not enough: another APFS volume in the internal
# container is still the boot disk. APFS synthesized disks are mapped to their
# physical stores first.
physical_disk_for_path() {
  local dev whole stores
  dev="$(df -P "$1" | tail -1 | awk '{print $1}')"
  # NB: plutil needs an explicit '-o -'; without it, '-extract ... -' writes
  # a file literally named '-' in the CWD instead of printing to stdout.
  whole="$(diskutil info -plist "$dev" | plutil -extract ParentWholeDisk raw -o - - 2>/dev/null || true)"
  [[ -n "$whole" ]] || { echo "unknown"; return; }
  # APFS: resolve the synthesized whole disk to its physical store(s).
  stores="$(diskutil info -plist "$whole" | plutil -extract APFSPhysicalStores json -o - - 2>/dev/null || true)"
  if [[ -n "$stores" && "$stores" != "null" ]]; then
    echo "$stores" | /usr/bin/python3 -c 'import json,sys,re; print(",".join(sorted({re.sub(r"s\d+$","",d["APFSPhysicalStore"]) for d in json.load(sys.stdin)})))'
  else
    echo "$whole"
  fi
}

BOOT_PHYS="$(physical_disk_for_path /)"
TARGET_PHYS="$(physical_disk_for_path "$TARGET")"
echo "boot disk: $BOOT_PHYS · target disk: $TARGET_PHYS"
if [[ "$TARGET_PHYS" == "unknown" || "$TARGET_PHYS" == "$BOOT_PHYS" ]]; then
  echo "REFUSING: target '$TARGET' is on the boot disk (or undeterminable)." >&2
  echo "A6 requires the backup on an EXTERNAL volume. Connect one and retry." >&2
  exit 3
fi

# ── passphrase from the Keychain (create on first run; never printed) ───────
get_passphrase() {
  /usr/bin/security find-generic-password -s "$KEYCHAIN_SERVICE" -a "$KEYCHAIN_ACCOUNT" -w 2>/dev/null
}
if ! PASS="$(get_passphrase)"; then
  echo "creating backup passphrase in Keychain ($KEYCHAIN_SERVICE)"
  NEW_PASS="$(/usr/bin/openssl rand -hex 32)"
  # security -i reads commands from stdin → the passphrase never hits argv.
  /usr/bin/security -i <<EOF
add-generic-password -s "$KEYCHAIN_SERVICE" -a "$KEYCHAIN_ACCOUNT" -w "$NEW_PASS" -U
EOF
  unset NEW_PASS
  PASS="$(get_passphrase)" || { echo "Keychain read-back failed (A6 hard stop)" >&2; exit 4; }
  echo "→ FIRST RUN: record the passphrase offline now (see header of this script)."
fi

IMAGE_PATH="$TARGET/$IMAGE_NAME"
MOUNTPOINT="/Volumes/$VOLNAME"

cleanup() {
  if mount | grep -q " $MOUNTPOINT "; then
    hdiutil detach "$MOUNTPOINT" -force >/dev/null 2>&1 || true
  fi
}
trap cleanup EXIT

# ── create the encrypted sparse image on first backup ───────────────────────
if [[ ! -e "$IMAGE_PATH" ]]; then
  echo "creating encrypted sparse image: $IMAGE_PATH"
  printf '%s' "$PASS" | hdiutil create -quiet \
    -type SPARSE -fs APFS -volname "$VOLNAME" -size "$IMAGE_SIZE" \
    -encryption AES-256 -stdinpass "$IMAGE_PATH"
fi

# ── attach, mirror, detach ───────────────────────────────────────────────────
echo "attaching image"
printf '%s' "$PASS" | hdiutil attach -quiet -stdinpass -mountpoint "$MOUNTPOINT" "$IMAGE_PATH"
unset PASS

echo "mirroring data dir → image (rsync -a --delete)"
mkdir -p "$MOUNTPOINT/data"
rsync -a --delete "$DATA_DIR/" "$MOUNTPOINT/data/"
date -u +"last-backup: %Y-%m-%dT%H:%M:%SZ" > "$MOUNTPOINT/BACKUP-INFO.txt"
echo "source: $DATA_DIR" >> "$MOUNTPOINT/BACKUP-INFO.txt"

FILE_COUNT="$(find "$MOUNTPOINT/data" -type f | wc -l | tr -d ' ')"
echo "detaching"
hdiutil detach "$MOUNTPOINT" -quiet
trap - EXIT

echo "✅ backup complete: $FILE_COUNT files in $IMAGE_PATH (AES-256 APFS sparse image)"
