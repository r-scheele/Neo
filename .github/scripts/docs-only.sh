#!/usr/bin/env bash
# Reads changed paths, one per line. Succeeds only when every path is prose that the Verify job checks.
set -euo pipefail

count=0
while IFS= read -r path || [ -n "$path" ]; do
  count=$((count + 1))
  case "$path" in
    docs/PROVIDER_CERTIFICATION.md) exit 1 ;; # Provider tests in the PostgreSQL job assert its contents.
    docs/*.md) ;;
    */*) exit 1 ;;
    *.md) ;;
    *) exit 1 ;;
  esac
done
((count > 0))
