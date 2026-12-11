#!/usr/bin/env bash
# First publish: npm run bootstrap:npm
# Include both optional removals in the same login: npm run bootstrap:npm -- --with-cleanup
# Cleanup later: npm run bootstrap:npm -- --cleanup
# Preview without signing in: npm run bootstrap:npm -- --dry-run
# If the trust link was approved before an interruption, resume with --from 3.
exec node "$(dirname -- "$0")/npm-bootstrap.mjs" "$@"
