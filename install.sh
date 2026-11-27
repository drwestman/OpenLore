#!/usr/bin/env bash
set -euo pipefail

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$script_dir"

bun install --no-save
bun run build

expected_version="$(node -p "require('./package.json').version")"
home_dir="${HOME%/}"
bun_install_dir="${BUN_INSTALL:-${home_dir}/.bun}"
global_bin="${bun_install_dir%/}/bin"
global_command="$global_bin/openlore"

mkdir -p "$global_bin"
chmod +x "$script_dir/dist/cli/index.js"
ln -sfn "$script_dir/dist/cli/index.js" "$global_command"

installed_version="$("$global_command" --version)"

if [[ "$installed_version" != "$expected_version" ]]; then
  printf 'Expected OpenLore %s, but the global command reports %s.\n' \
    "$expected_version" "$installed_version" >&2
  exit 1
fi

skill_dirs=()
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

add_skill_target "${home_dir}/.gemini/config/skills" 1
add_skill_target "${home_dir}/.codex/skills" 1
add_skill_target "${home_dir}/.config/opencode/skills" 1
add_skill_target "${home_dir}/.claude/skills" 1
add_skill_target "${home_dir}/.gemini/antigravity-cli/skills" 0
add_skill_target "${home_dir}/.gemini/skills" 0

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

printf 'Installed OpenLore %s globally at %s/openlore.\n' \
  "$installed_version" "$global_bin"
printf 'Installed %d OpenLore skills globally to:\n' "${#skill_dirs[@]}"
for target_dir in "${skill_targets[@]}"; do
  printf '  %s\n' "$target_dir"
done
