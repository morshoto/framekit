#!/usr/bin/env bash
set -euo pipefail
log="$RUNNER_TEMP/framekit-phase-times"
echo "$1 $(date +%s)" >> "$log"
if [[ "$1" = end ]]; then
  {
    echo "### Deterministic job wall time by phase"
    echo "Intervals include step transitions. Skipped steps may take zero seconds."
    echo "| Phase | Seconds |"
    echo "| --- | --- |"
    awk 'NR > 1 { print "| " phase " | " ($2 - start) " |" } { phase=$1; start=$2 }' "$log"
  } >> "$GITHUB_STEP_SUMMARY"
fi
