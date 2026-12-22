import { describe, expect, it } from "bun:test"
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { dirname, resolve, relative, sep } from "node:path"
import {
  DIST_DOC_ENTRIES,
  MIRROR_ENTRIES,
  ADAPTED_ENTRIES,
  GENERATED_ADAPTED_ENTRIES,
  MANUAL_ADAPTED_ENTRIES,
  DOCS_SOURCE_DIR,
  DIST_DOCS_DIR,
  renderDistDoc,
} from "../scripts/dist-sync-manifest.ts"

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const DIST_DOCS_ABS = resolve(REPO_ROOT, DIST_DOCS_DIR)

function read(abs: string): string {
  return readFileSync(abs, "utf-8")
}

function listFiles(dir: string): string[] {
  return readdirSync(dir, { recursive: true })
    .map((p) => resolve(dir, typeof p === "string" ? p : p.toString()))
    .filter((p) => statSync(p).isFile())
}

describe("dist/docs packaging sync contract", () => {
  it("every packaged dist/docs file is classified in the manifest", () => {
    const onDisk = listFiles(DIST_DOCS_ABS)
      .map((p) => relative(DIST_DOCS_ABS, p).split(sep).join("/"))
      .sort()
    const declared = DIST_DOC_ENTRIES.map((e) => e.rel).sort()
    expect(onDisk).toEqual(declared)
  })

  it("mirror copies are byte-identical to their docs/ source", () => {
    const offenders: string[] = []
    for (const entry of MIRROR_ENTRIES) {
      const source = resolve(REPO_ROOT, DOCS_SOURCE_DIR, entry.rel)
      const packaged = resolve(DIST_DOCS_ABS, entry.rel)
      expect(existsSync(source)).toBe(true)
      expect(existsSync(packaged)).toBe(true)
      if (read(source) !== read(packaged)) offenders.push(entry.rel)
    }
    expect(offenders).toEqual([])
  })

  it("adapted copies exist, keep a canonical source, and record a reason", () => {
    for (const entry of ADAPTED_ENTRIES) {
      const source = resolve(REPO_ROOT, DOCS_SOURCE_DIR, entry.rel)
      const packaged = resolve(DIST_DOCS_ABS, entry.rel)
      expect(existsSync(source)).toBe(true)
      expect(existsSync(packaged)).toBe(true)
      expect(entry.reason?.trim()).toBeTruthy()
    }
  })

  it("generates every adapted reference deterministically from its canonical source", () => {
    const adaptedReferences = ADAPTED_ENTRIES.filter((entry) => entry.rel.startsWith("reference/"))
    expect(GENERATED_ADAPTED_ENTRIES.filter((entry) => entry.rel.startsWith("reference/"))).toEqual(adaptedReferences)
    expect(MANUAL_ADAPTED_ENTRIES.some((entry) => entry.rel.startsWith("reference/"))).toBe(false)

    for (const entry of adaptedReferences) {
      const source = read(resolve(REPO_ROOT, DOCS_SOURCE_DIR, entry.rel))
      const packaged = read(resolve(DIST_DOCS_ABS, entry.rel))
      expect(renderDistDoc(entry, source)).toBe(packaged)
    }
  })

  it("fails closed when an adapted source fragment is missing or duplicated", () => {
    if (GENERATED_ADAPTED_ENTRIES.length === 0) return // no adapted entries declared (pruned upstream-index docs)
    const entry = GENERATED_ADAPTED_ENTRIES[0]
    const fragment = entry.replacements?.[0]?.from || ""

    expect(() => renderDistDoc(entry, "source fragment is absent")).toThrow("found 0")
    expect(() => renderDistDoc(entry, `${fragment}\n${fragment}`)).toThrow("found 2")
  })

  it("adapted copies do not ship repo-relative upstreams/ paths", () => {
    const offenders: string[] = []
    for (const entry of ADAPTED_ENTRIES) {
      const content = read(resolve(DIST_DOCS_ABS, entry.rel))
      if (content.includes("upstreams/")) offenders.push(entry.rel)
    }
    expect(offenders).toEqual([])
  })

  it("carries the decision-provenance and independently verifiable Slice rules into the packaged quality gate", () => {
    const source = read(resolve(REPO_ROOT, "docs/reference/planning-quality-gate.md"))
    const packaged = read(resolve(REPO_ROOT, "plugins/immune-brain/dist/docs/reference/planning-quality-gate.md"))

    expect(packaged).toBe(source)
    for (const fragment of [
      "names exactly one source",
      "an upstream `BR-*` ID, repository evidence, or a delegated technical choice",
      "a user-owned decision that names no source is a defect",
      "multi-TaskIntent Initiative only",
      "when that Slice alone has landed",
      "horizontal layer slice",
      "integrate-and-verify Slice",
      "`User scenarios` section",
      "keeps its upstream `BR-SCN-<n>` ID",
      "`no user-visible change` requires a recorded reason",
    ]) {
      expect(source).toContain(fragment)
    }
  })

  it("packages the code-review role prompt with its finding evidence contract", () => {
    const runtime = read(resolve(REPO_ROOT, "plugins/immune-brain/runtime/prompts/code-review.md"))
    const packaged = read(resolve(REPO_ROOT, "plugins/immune-brain/dist/role-prompts/code-review.md"))
    expect(packaged).toBe(runtime)
    expect(runtime).toContain("caller_chain")
    expect(runtime).toContain("violated")
    expect(runtime).toContain("sha256")
  })
})

// ADR 0043 Slice 2 (external-approval-seam AC3): the external approval seam is
// orchestrator-neutral, and no Agent-facing instruction lets a session use it.
describe("external approval seam packaged contract", () => {
  const packaged = [
    "plugins/immune-brain/BASELINE.md",
    "plugins/immune-brain/dist/BASELINE.md",
    "plugins/immune-brain/runtime/prompts/executor.md",
    "plugins/immune-brain/dist/role-prompts/executor.md",
  ]

  it("BASELINE and the executor prompt forbid Agent sessions from invoking imm-kernel approve", () => {
    for (const rel of packaged) {
      const text = read(resolve(REPO_ROOT, rel)).replace(/\s+/g, " ")
      expect(text, rel).toMatch(/[Nn]ever (invokes?|run) `imm-kernel approve`/)
    }
  })

  it("ADR 0043, the config reference and its mirror carry no orchestrator-specific gate schema", () => {
    for (const rel of [
      "docs/adr/0043-loop-daemon-freeze-and-extraction.md",
      "docs/reference/immune-brain-config.md",
      "plugins/immune-brain/dist/docs/reference/immune-brain-config.md",
    ]) {
      const text = read(resolve(REPO_ROOT, rel))
      for (const banned of ["takt", "GateRequest", "GateResponse", ".takt/", "Ed25519"])
        expect(text.includes(banned), `${rel} mentions ${banned}`).toBe(false)
      if (rel.startsWith("docs/adr/")) expect(text).toContain("imm-kernel approve")
      else expect(text).toContain("external_approval")
    }
  })
})

describe("tri-host drive mirror & contract alignment (S4-A1)", () => {
  function detectBaselineDriftOrStaleDrive(copies: [string, string, string], driveText: string): string[] {
    const issues: string[] = []
    if (copies[1] !== copies[0] || copies[2] !== copies[0]) issues.push("baseline_mirror_drift")
    if (driveText.includes("a result without `stop_command` is a failure")) issues.push("unconditional_manual_stop")
    if (driveText.includes("a `critical` Slice (which requires an explicit single-task human turn)")) issues.push("stale_critical_slice_halt")
    return issues
  }

  it("keeps canonical BASELINE.md and packaged mirrors identical alongside non-stale drive instructions", () => {
    const copies: [string, string, string] = [
      read(resolve(REPO_ROOT, "plugins/immune-brain/BASELINE.md")),
      read(resolve(REPO_ROOT, "plugins/immune-brain/skills/BASELINE.md")),
      read(resolve(REPO_ROOT, "plugins/immune-brain/dist/BASELINE.md")),
    ]
    const drive = read(resolve(REPO_ROOT, "plugins/immune-brain/dist/drive.md"))
    expect(detectBaselineDriftOrStaleDrive(copies, drive)).toEqual([])
    expect(read(resolve(REPO_ROOT, "skills/drive/SKILL.md"))).toBe(
      read(resolve(REPO_ROOT, "plugins/immune-brain/skills/drive/SKILL.md")),
    )
    expect(detectBaselineDriftOrStaleDrive([copies[0], `${copies[0]}\n# drift`, copies[2]], drive)).toContain("baseline_mirror_drift")
    expect(detectBaselineDriftOrStaleDrive(copies, "a result without `stop_command` is a failure")).toContain("unconditional_manual_stop")
    expect(detectBaselineDriftOrStaleDrive(copies, "a `critical` Slice (which requires an explicit single-task human turn)")).toContain("stale_critical_slice_halt")
  })

  it("resolves every relative markdown heading anchor across packaged skills and dist contracts", () => {
    const headingSlug = (title: string): string =>
      title
        .trim()
        .toLowerCase()
        .replace(/[`*~]/g, "")
        .replace(/[^\p{L}\p{N}\s_-]/gu, "")
        .replace(/\s+/g, "-")

    const headingSlugs = (markdown: string): Set<string> => {
      const slugs = new Set<string>()
      const counts = new Map<string, number>()
      let inFence = false
      for (const line of markdown.split(/\r?\n/)) {
        if (/^\s*(`{3,}|~{3,})/.test(line)) { inFence = !inFence; continue }
        if (inFence) continue
        const m = /^#{1,6}\s+(.+?)\s*#*\s*$/.exec(line)
        if (!m) continue
        const base = headingSlug(m[1]!)
        const n = counts.get(base) ?? 0
        counts.set(base, n + 1)
        slugs.add(n === 0 ? base : `${base}-${n}`)
      }
      return slugs
    }

    const broken: string[] = []
    const files = [
      ...listFiles(resolve(REPO_ROOT, "plugins/immune-brain/skills")),
      ...listFiles(resolve(REPO_ROOT, "plugins/immune-brain/dist")),
    ].filter((abs) => abs.endsWith(".md"))

    for (const file of files) {
      let inFence = false
      for (const line of read(file).split(/\r?\n/)) {
        if (/^\s*(`{3,}|~{3,})/.test(line)) { inFence = !inFence; continue }
        if (inFence) continue
        for (const match of line.matchAll(/\]\(([^)\s]+)\)/g)) {
          const target = match[1] ?? ""
          if (/^(https?:|mailto:|data:)/i.test(target)) continue
          const hashIdx = target.indexOf("#")
          if (hashIdx === -1) continue
          const relFile = target.slice(0, hashIdx)
          const anchor = target.slice(hashIdx + 1)
          const dest = relFile ? resolve(dirname(file), relFile) : file
          if (!existsSync(dest)) {
            broken.push(`${relative(REPO_ROOT, file)} -> ${target} (missing file)`)
            continue
          }
          if (!headingSlugs(read(dest)).has(anchor)) {
            broken.push(`${relative(REPO_ROOT, file)} -> ${target} (missing #${anchor})`)
          }
        }
      }
    }
    expect(broken).toEqual([])
  })
})

describe("executor settlement disclosure contract (#601)", () => {
  const flat = (rel: string) => read(resolve(REPO_ROOT, rel)).replace(/\s+/g, " ")
  const section = (text: string, heading: string) => {
    const start = text.indexOf(heading)
    expect(start, heading).toBeGreaterThanOrEqual(0)
    const next = text.indexOf("\n## ", start + heading.length)
    return (next === -1 ? text.slice(start) : text.slice(start, next)).replace(/\s+/g, " ")
  }

  it("requires the Executor to disclose 3-5 decisions and assumptions via advance_assurance into the settlement record", () => {
    const source = read(resolve(REPO_ROOT, "plugins/immune-brain/runtime/prompts/executor.md"))
    const packaged = read(resolve(REPO_ROOT, "plugins/immune-brain/dist/role-prompts/executor.md"))
    const agSource = read(resolve(REPO_ROOT, "plugins/immune-brain-antigravity/runtime/prompts/executor.md"))
    const agPackaged = read(resolve(REPO_ROOT, "plugins/immune-brain-antigravity/dist/role-prompts/executor.md"))
    expect(packaged).toBe(source)
    expect(agSource).toBe(source)
    expect(agPackaged).toBe(source)

    const text = source.replace(/\s+/g, " ")
    for (const phrase of [
      "### Settlement Disclosure",
      "3–5",
      "optional `settlement_disclosure` array on `advance_assurance`",
      "defaults chosen",
      "out-of-scope trade-offs",
      "requirement reinterpretation",
      "not a machine gate, quiz, or confirmation step",
      "not an Executor authority write",
    ]) {
      expect(text).toContain(phrase)
    }
    expect(text).toMatch(/durable `TaskRecord` \*\*settlement record\*\* alongside the QA evidence and forwards them to the Review brief — not into the transient completion output/)
  })

  it("wires the executable settlement disclosure channel consistently into drive.md and its Antigravity mirror", () => {
    const drive = read(resolve(REPO_ROOT, "plugins/immune-brain/dist/drive.md"))
    const agDrive = read(resolve(REPO_ROOT, "plugins/immune-brain-antigravity/dist/drive.md"))
    expect(agDrive).toBe(drive)
    expect(drive).toContain("role-prompts/executor.md#settlement-disclosure")

    const loop = section(drive, "## Execution Loop")
    expect(loop).toContain("role-prompts/executor.md#settlement-disclosure")
    expect(loop).toMatch(/via `advance_assurance`'s optional `settlement_disclosure` parameter so the Kernel persists it in the durable `TaskRecord` settlement record alongside QA evidence and forwards it to Review — not into the transient completion output/)
    expect(loop).toContain("never a machine gate, quiz, or confirmation step")

    const decisions = section(drive, "## Decisions and Recovery")
    expect(decisions).toContain("role-prompts/executor.md#settlement-disclosure")
    expect(decisions).toMatch(/via `advance_assurance`'s optional `settlement_disclosure` parameter so the Kernel persists them in the durable `TaskRecord` settlement record alongside QA evidence and forwards them to Review — not into the transient completion output/)
    expect(decisions).toContain("no machine gate, quiz, confirmation step")

    const observable = section(drive, "## Observable Output")
    expect(observable).toContain("3–5 decisions and assumptions")
    expect(observable).toMatch(/via `advance_assurance`'s optional `settlement_disclosure` parameter into the durable `TaskRecord` settlement record alongside QA evidence \(and forwarded to Review\) — not into this transient completion output/)
    expect(observable).toContain("no machine gate, quiz, or confirmation step")
  })

  it("keeps draw-up descriptor discipline and code-review prompt out of scope", () => {
    const drawUp = read(resolve(REPO_ROOT, "plugins/immune-brain/dist/draw-up.md"))
    const descriptorStart = drawUp.indexOf("### Verification Descriptor Discipline")
    expect(descriptorStart).toBeGreaterThanOrEqual(0)
    const descriptorNext = drawUp.indexOf("\n## ", descriptorStart + 1)
    const descriptorSection = drawUp.slice(descriptorStart, descriptorNext === -1 ? undefined : descriptorNext)
    expect(descriptorSection).not.toContain("Settlement Disclosure")
    expect(flat("plugins/immune-brain/runtime/prompts/code-review.md")).not.toContain("Settlement Disclosure")
  })
})
