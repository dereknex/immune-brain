import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const REGISTRY = resolve(import.meta.dir, "../../plugins/immune-brain/skills/registry.yaml");

/**
 * Retired internal-skill directory slot (`authority-review` moved to
 * `plugins/immune-brain/runtime/prompts/authority-review.md`). Kept empty so
 * callers iterating `INTERNAL_SKILL_NAMES` see zero internal skills in `skills/`.
 */
export const INTERNAL_SKILL_NAMES: readonly string[] = [];

/** Public Skill names in canonical registry order. */
export function publicSkillNames(): string[] {
	const registry = Bun.YAML.parse(readFileSync(REGISTRY, "utf8")) as { skills: Array<{ name: string }> };
	return registry.skills.map((skill) => skill.name);
}
