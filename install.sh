#!/usr/bin/env bash
set -euo pipefail

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

add_skill_target() {
  local target_dir="$1"
  local create_if_missing="$2"

  if [[ ! -d "$target_dir" ]]; then
    if [[ "$create_if_missing" != "1" ]]; then
      return 0
    fi
    mkdir -p "$target_dir"
  fi

  local canonical_dir
  canonical_dir="$(cd -P "$target_dir" && pwd -P)"

  if [[ ${#resolved_skill_targets[@]} -gt 0 ]]; then
    local existing
    for existing in "${resolved_skill_targets[@]}"; do
      if [[ "$existing" == "$canonical_dir" ]]; then
        return 0
      fi
    done
  fi

  skill_targets+=("$target_dir")
  resolved_skill_targets+=("$canonical_dir")
}

sync_skill_dir() {
  local src_dir="$1"
  local target_root="$2"
  local skill_name
  skill_name="$(basename "$src_dir")"
  local dest_dir="$target_root/$skill_name"
  local stage_dir
  stage_dir="$(mktemp -d "$target_root/.openlore-skill.XXXXXX")"

  if ! cp -RPp "$src_dir" "$stage_dir/"; then
    rm -rf "$stage_dir"
    return 1
  fi

  if [[ -L "$dest_dir" ]]; then
    rm -f "$dest_dir"
  else
    rm -rf "$dest_dir"
  fi

  if ! mv "$stage_dir/$skill_name" "$dest_dir"; then
    rm -rf "$stage_dir"
    return 1
  fi

  rmdir "$stage_dir"
}

ensure_antigravity_mcp_permission() {
  local settings_path="$1"
  local rule="$2"
  local helper_path="${3:-$script_dir/dist/cli/install/antigravity-settings.js}"

  node "$helper_path" "$settings_path" "$rule"
}

main() {
  cd "$script_dir"

  bun install --no-save
  bun run build

  local expected_version
  expected_version="$(node -p "require('./package.json').version")"
  local home_dir="${HOME%/}"
  local bun_install_dir="${BUN_INSTALL:-${home_dir}/.bun}"
  local global_bin="${bun_install_dir%/}/bin"
  local global_command="$global_bin/openlore"

  mkdir -p "$global_bin"
  chmod +x "$script_dir/dist/cli/index.js"
  ln -sfn "$script_dir/dist/cli/index.js" "$global_command"

  local installed_version
  installed_version="$("$global_command" --version)"

  if [[ "$installed_version" != "$expected_version" ]]; then
    printf 'Expected OpenLore %s, but the global command reports %s.\n' \
      "$expected_version" "$installed_version" >&2
    exit 1
  fi

  local skill_dirs=()
  local candidate
  for candidate in "$script_dir/skills"/*; do
    if [[ -d "$candidate" && -f "$candidate/SKILL.md" ]]; then
      skill_dirs+=("$candidate")
    fi
  done

  if [[ ${#skill_dirs[@]} -eq 0 ]]; then
    printf 'No skill directories containing SKILL.md found in %s/skills.\n' \
      "$script_dir" >&2
    exit 1
  fi

  skill_targets=()
  resolved_skill_targets=()

  add_skill_target "${home_dir}/.gemini/config/skills" 1
  add_skill_target "${home_dir}/.codex/skills" 1
  add_skill_target "${home_dir}/.config/opencode/skills" 1
  add_skill_target "${home_dir}/.claude/skills" 1
  add_skill_target "${home_dir}/.gemini/antigravity-cli/skills" 0
  add_skill_target "${home_dir}/.gemini/skills" 0

  local target_dir skill_dir skill_name
  for target_dir in "${skill_targets[@]}"; do
    for skill_dir in "${skill_dirs[@]}"; do
      sync_skill_dir "$skill_dir" "$target_dir"
      skill_name="$(basename "$skill_dir")"
      if [[ ! -f "$target_dir/$skill_name/SKILL.md" ]]; then
        printf 'Expected installed skill at %s/%s/SKILL.md.\n' \
          "$target_dir" "$skill_name" >&2
        exit 1
      fi
    done
  done

  # Antigravity CLI reads ~/.gemini/antigravity-cli/settings.json even when canonical
  # skills live under ~/.gemini/config/skills (so settings.json is created if absent).
  local antigravity_settings="${home_dir}/.gemini/antigravity-cli/settings.json"
  local antigravity_mcp_rule='mcp(openlore/*)'
  local antigravity_settings_status
  if ! antigravity_settings_status="$(
    ensure_antigravity_mcp_permission \
      "$antigravity_settings" \
      "$antigravity_mcp_rule" \
      "$script_dir/dist/cli/install/antigravity-settings.js"
  )"; then
    printf 'Failed to update Antigravity CLI settings at %s; OpenLore %s and %d skills were still installed.\n' \
      "$antigravity_settings" "$installed_version" "${#skill_dirs[@]}" >&2
    exit 1
  fi

  printf 'Installed OpenLore %s globally at %s/openlore.\n' \
    "$installed_version" "$global_bin"
  printf 'Installed %d OpenLore skills globally to:\n' "${#skill_dirs[@]}"
  for target_dir in "${skill_targets[@]}"; do
    printf '  %s\n' "$target_dir"
  done
  case "$antigravity_settings_status" in
    created)
      printf 'Created %s allowing %s.\n' \
        "$antigravity_settings" "$antigravity_mcp_rule"
      ;;
    updated)
      printf 'Allowed %s in %s.\n' \
        "$antigravity_mcp_rule" "$antigravity_settings"
      ;;
    already_allowed)
      printf 'Antigravity MCP tools already allowed (%s) in %s.\n' \
        "$antigravity_mcp_rule" "$antigravity_settings"
      ;;
    *)
      printf 'Unexpected Antigravity settings status: %s\n' \
        "$antigravity_settings_status" >&2
      exit 1
      ;;
  esac
}

if [[ "${BASH_SOURCE[0]}" == "${0}" ]]; then
  main "$@"
fi
