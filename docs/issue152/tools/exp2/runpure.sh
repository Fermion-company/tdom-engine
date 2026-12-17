set -e
cd "$E"
nice -n 10 node --test tests/reopen-*.test.js > "$Z/reopen.log" 2>&1
tail -8 "$Z/reopen.log"
cd "$H"
nice -n 10 node --test tests/tdom-build-lease.test.cjs tests/live-preview-startup.test.cjs tests/tdom-history-lifecycle.test.cjs tests/tdom-jump-to-source.test.cjs tests/live-preview-page-limit.test.cjs tests/live-preview-window.test.cjs > "$Z/host.log" 2>&1
tail -8 "$Z/host.log"
