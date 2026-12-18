# Optional: lets the "AI usage" bar show your Claude limits.
# Claude Code only hands its 5-hour / weekly limits to your statusline script, so the script has to
# save them. Add these three lines to your statusline script (the one set as "statusLine" in
# ~/.claude/settings.json), after the line that reads stdin into INPUT and after JQ is defined.
# They write one small local file (no secrets, no network) that the bar reads.
#
#   INPUT=$(cat)
#   JQ=$(command -v jq || echo /usr/bin/jq)
#
USAGE=$(printf '%s' "$INPUT" | "${JQ:-jq}" -c 'select(.rate_limits) | {t: (now | floor), five_hour: .rate_limits.five_hour, seven_day: .rate_limits.seven_day}' 2>/dev/null)
[ -n "$USAGE" ] && printf '%s\n' "$USAGE" > "${CLAUDE_CONFIG_DIR:-$HOME/.claude}/herdr-usage.json"
