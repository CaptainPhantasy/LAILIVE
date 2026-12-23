#!/bin/sh
# Vercel's Ignored Build Step (vercel.json ignoreCommand). Exit 1 builds; exit 0 skips.
# Production (main) always builds. A preview builds only when its commit message asks
# for one with [preview], so a push to a work-in-progress branch costs no build minutes.
# GitHub Actions runs the full test suite on every pull request either way. (2026-12-11)
if [ "$VERCEL_ENV" = "production" ]; then exit 1; fi
case "$VERCEL_GIT_COMMIT_MESSAGE" in
  *"[preview]"*) exit 1 ;;
esac
echo "Preview build skipped: put [preview] in the commit message to build one."
exit 0
