#!/bin/sh
# Claude Code status line (needs jq):
# "folder (branch)" on the left, "model • effort • context %" on the right
input=$(cat)
dir=$(echo "$input" | jq -r '.workspace.current_dir // .cwd')
model=$(echo "$input" | jq -r '.model.display_name // .model.id')
effort=$(echo "$input" | jq -r '.effort.level // empty')
pct=$(echo "$input" | jq -r '.context_window.used_percentage // empty')

branch=$(git -C "$dir" branch --show-current 2>/dev/null)
left="$(basename "$dir")${branch:+ ($branch)}"

dim='\033[2m'; yellow='\033[33m'; red='\033[31m'; reset='\033[0m'
# Context use turns yellow at 70% and red at 90%
if [ -z "$pct" ]; then ctx="?%"; color=$dim
else
  pct=${pct%.*}; ctx="${pct}%"
  if [ "$pct" -ge 90 ]; then color=$red; elif [ "$pct" -ge 70 ]; then color=$yellow; else color=$dim; fi
fi

printf "${dim}%s  ·  %s${effort:+ • $effort} • ${reset}${color}%s${reset}\n" "$left" "$model" "$ctx"
