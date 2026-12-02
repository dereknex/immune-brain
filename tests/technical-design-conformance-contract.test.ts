import { describe, expect, it } from "bun:test"
import { readFileSync } from "node:fs"
import { dirname, resolve } from "node:path"

const REPO_ROOT = resolve(import.meta.dir, "..")
const read = (path: string) => readFileSync(resolve(REPO_ROOT, path), "utf-8")

const PLANNER = read("plugins/immune-brain/dist/draw-up.md")
const QA = read("plugins/immune-brain/dist/role-prompts/qa.md")
const QUALITY_GATE = read("docs/reference/planning-quality-gate.md")

function expectAll(text: string, required: string[], forbidden: string[] = []) {
  for (const fragment of required) expect(text).toContain(fragment)
  for (const fragment of forbidden) expect(text).not.toContain(fragment)
}

describe("risk-tiered Technical Design conformance contract", () => {
  it("keeps Spec as the single conditional Technical Design baseline", () => {
    expectAll(PLANNER, [
      "Design-Depth Classification",
      "Low risk",
      "Medium risk",
      "High risk",
      "Technical Design in the Spec",
      "Spec is the single Technical Design baseline",
      "TaskIntent acceptance and scope reference the applicable design decisions or invariants without copying Technical Design prose",
      "contract, ownership, security, persistence, compatibility, or multi-component",
    ])
  })

  it("requires Mermaid only when it clarifies a diagrammable complex relationship", () => {
    expectAll(PLANNER, [
      "Mermaid is required only when",
      "structure, sequence, data flow, or state transition",
      "Mermaid is not a universal gate",
    ], [
      "Mermaid is required for every change",
    ])
  })

  it("makes final QA Design Conformance evidence-based and keeps design authority with Planner", () => {
    expectAll(QA, [
      "Design Conformance",
      "latest referenced Spec",
      "implementation evidence",
      "local implementation mismatch",
      "return `rework`",
      "return `replan`",
      "QA must not approve a changed design",
      "silently accept a deviation",
    ])
  })

  it("makes elevated-risk quality guidance cover design depth, diagram intent, and conformance routing", () => {
    expectAll(QUALITY_GATE, [
      "design-depth classification",
      "Technical Design baseline",
      "Mermaid only when it clarifies",
      "Design Conformance",
      "Spec-to-implementation evidence",
      "local implementation mismatch",
      "structural or intended design change",
    ])
  })

  it("requires materially relevant technical-design views in the canonical Planner contract", () => {
    expectAll(PLANNER, [
      "materially relevant",
      "architecture layers",
      "service/component interfaces",
      "data flow",
      "state transitions",
      "temporal sequence",
      "Design views",
      "The Spec is the single Technical Design baseline",
      "Low risk remains concise",
    ])
  })

  it("uses Technical Design as a TaskIntent retain/split dimension without count-based splitting or prose Plan revival", () => {
    expectAll(PLANNER, [
      "TaskIntent decomposition",
      "Split a successor TaskIntent",
      "coherent executable slice",
      "risk treatment",
      "Do not split merely because the design names several layers, files, or services",
      "revive prose Plan",
    ])
  })

  it("treats one primary trust-boundary invariant as a Planner default with an atomic-outcome exception", () => {
    for (const text of [PLANNER, QUALITY_GATE]) {
      expectAll(text, [
        "one primary trust-boundary invariant",
        "traversing several boundaries",
        "one atomic security outcome",
        "unsafe or unusable intermediate state",
        "Planner judgment",
        "Enrollment counting rule",
      ])
    }
  })

  it("requires view-specific decision content in the packaged Planner contract", () => {
    expectAll(PLANNER, [
      "required decision content",
      "layer responsibilities",
      "dependency direction",
      "ownership, and prohibited coupling",
      "inputs, outputs, errors",
      "compatibility/versioning",
      "caller/callee ownership",
      "source",
      "transformations, validation",
      "destination",
      "failure handling",
      "legal transitions",
      "trigger",
      "invariant",
      "terminal ownership",
      "recovery",
      "ordered interactions",
      "authority at each point",
      "interruption behavior",
      "idempotency",
    ])
  })

  it("makes elevated-risk quality guidance cover design-view selection and TaskIntent decomposition", () => {
    expectAll(QUALITY_GATE, [
      "design-view selection",
      "materially relevant",
      "architecture layers",
      "TaskIntent decomposition",
      "Do not split merely because the design names several layers, files, or services",
    ])
  })

  it("requires one named source per decision and acceptance in both contracts", () => {
    expectAll(PLANNER, [
      "Decision Provenance",
      "Every Spec decision and every acceptance names a grounded source",
      "an optional upstream `BR-*` ID, a confirmed inline clarification choice, repository evidence with a concrete path, or a delegated technical choice",
      "optional upstream `BR-*`",
      "removes or clarifies inline",
    ], [
      "the source must be a `BR-DEC` item",
    ])
    expectAll(QUALITY_GATE, [
      "Brainstorm traceability",
      "names exactly one source",
      "an upstream `BR-*` ID, repository evidence, or a delegated technical choice",
      "a user-owned decision that names no source is a defect",
      "`User scenarios` section",
      "keeps its upstream `BR-SCN-<n>` ID",
      "Spec-local `SCN-<n>`",
      "`automated` with at least one acceptance ID",
      "`manual` with the reason it cannot be automated",
      "the mapping is one-way",
      "exactly one Slice",
      "the one that first makes it observable",
      "`BR-SCN-*` items fall under the existing handoff completeness check",
      "a scenario with no source is a defect",
      "`no user-visible change` requires a recorded reason",
    ])
  })

  it("scopes the independently verifiable Slice rule to multi-TaskIntent Initiatives", () => {
    for (const text of [PLANNER, QUALITY_GATE]) {
      expectAll(text, [
        "multi-TaskIntent Initiative only",
        "when that Slice alone has landed",
        "no acceptance may require another unfinished Slice's work to pass",
        "horizontal layer slice",
        "wide mechanical refactor",
        "integrate-and-verify Slice",
        "Planner judgment",
        "Enrollment counting rule",
      ])
    }
  })

  it("omits compulsory diagram and audit ceremony for Low risk while keeping elevated-risk evidence", () => {
    expectAll(PLANNER, [
      "Only a Medium/High risk Spec whose design requires a diagram records `**Diagram decision**: required` and a non-empty `**Diagram reason**:`",
      "A Spec that needs no diagram records neither field and does not explain the omission",
      "Low-risk Specs omit the empty ceremony and record neither field",
      "Medium/High risk work records a `Devil's Advocate Audit`",
      "Low-risk work omits the empty template",
    ], [
      // D10: a Spec that needs no diagram carries no diagram fields, and an omitted
      // design view is no longer explained.
      "`**Diagram decision**: required|not_required`",
      "`not_required` explains why prose is sufficient",
      "why any omitted view cannot affect the design",
    ])
    expectAll(QUALITY_GATE, [
      "Only a Medium/High risk Spec whose design requires a diagram records `**Diagram decision**: required` and a non-empty `**Diagram reason**:`",
      "A Spec that needs no diagram records neither field and does not explain the omission",
      "Low-risk Specs omit the empty ceremony and record neither field",
    ], [
      "`**Diagram decision**: required|not_required`",
      "`not_required` explains why prose is sufficient",
    ])
    for (const obsolete of [
      "Every new or revised Spec records `**Diagram decision**",
      "Record a `Devil's Advocate Audit` in the Spec covering",
    ]) {
      expect(PLANNER).not.toContain(obsolete)
      expect(QUALITY_GATE).not.toContain(obsolete)
    }
  })

  it("adds an advisory false-compromise check reachable from the Planner", () => {
    const patterns = ["Segmentation","Extraction","Preliminary Action","Beforehand Cushioning","Inversion","Dynamics","Blessing in Disguise","Intermediary","Self-Service","Cheap Dispensables"]
    expectAll(QUALITY_GATE, [
      "**false-compromise check**",
      "Medium/High risk Spec",
      "design-option presentation rule",
      "advisory",
      "never a Planner decision",
      "secondary cost",
      "No false compromise detected",
      "authority invariants",
      ...patterns,
    ])
    expect(QUALITY_GATE.indexOf("- **false-compromise check**")).toBeGreaterThan(
      QUALITY_GATE.indexOf("- **design-option presentation**"),
    )
    expectAll(PLANNER, ["false-compromise check", "docs/reference/planning-quality-gate.md"])
    for (const review of [
      "plugins/immune-brain/dist/role-prompts/code-review.md",
      "plugins/immune-brain/runtime/prompts/code-review.md",
    ]) {
      const text = read(review)
      expect(text).not.toContain("false compromise")
      expect(text).not.toContain("false-compromise")
    }
    for (const [copy, source] of [
      ["plugins/immune-brain/dist/docs/reference/planning-quality-gate.md", "docs/reference/planning-quality-gate.md"],
      ["plugins/immune-brain-antigravity/dist/docs/reference/planning-quality-gate.md", "docs/reference/planning-quality-gate.md"],
      ["plugins/immune-brain-antigravity/dist/draw-up.md", "plugins/immune-brain/dist/draw-up.md"],
    ]) {
      expect(read(copy)).toBe(read(source))
    }
    for (const drawUpRel of [
      "plugins/immune-brain/dist/draw-up.md",
      "plugins/immune-brain-antigravity/dist/draw-up.md",
    ]) {
      const drawUpPath = resolve(REPO_ROOT, drawUpRel)
      const text = readFileSync(drawUpPath, "utf-8")
      expect(text).toContain("[docs/reference/planning-quality-gate.md](docs/reference/planning-quality-gate.md)")
      expect(text).toContain("`64`")
      expect(text).toContain("`512` UTF-8 bytes")
      const resolved = resolve(dirname(drawUpPath), "docs/reference/planning-quality-gate.md")
      expect(readFileSync(resolved, "utf-8")).toBe(QUALITY_GATE)
    }
  })
})
