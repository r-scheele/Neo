#!/bin/sh
set -eu
document=$(/bin/cat)
case "$document" in
  '%PDF-1.7
Synthetic school letter for Neo tests.
%%EOF'|'%PDF-1.7
Synthetic replacement school letter.
%%EOF')
    echo accepted ;;
  '%PDF-1.7
Synthetic scanner failure.')
    exit 2 ;;
  '%PDF-1.7
Synthetic scanner infected.') echo infected ;;
  '%PDF-1.7
Synthetic scanner unsupported.') echo unsupported ;;
  *) echo rejected ;;
esac
