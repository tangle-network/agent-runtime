[**@tangle-network/agent-runtime**](README.md)

***

[@tangle-network/agent-runtime](README.md) / profiles

# profiles

## Interfaces

### GraphDesignerProfileOptions

#### Properties

##### profile

> `readonly` **profile**: `AgentProfile`

Caller-owned exact harness/model, tools, permissions, connections and other capabilities.

##### name?

> `readonly` `optional` **name?**: `string`

***

### ResearchTask

**`Experimental`**

Task contract for a source-grounded research agent.

#### Properties

##### question

> **question**: `string`

**`Experimental`**

The research question to answer.

##### scope?

> `optional` **scope?**: `string`

**`Experimental`**

Bound: e.g. "audience for cpg-founder ICP".

##### knowledgeNamespace

> **knowledgeNamespace**: `string`

**`Experimental`**

Multi-tenant scope (customer-id, workspace-id). Validator enforces.

##### sources?

> `optional` **sources?**: [`ResearchSource`](#researchsource)[]

**`Experimental`**

##### recencyWindow?

> `optional` **recencyWindow?**: `object`

**`Experimental`**

###### since?

> `optional` **since?**: `Date`

###### until?

> `optional` **until?**: `Date`

##### maxItems?

> `optional` **maxItems?**: `number`

**`Experimental`**

##### minConfidence?

> `optional` **minConfidence?**: `number`

**`Experimental`**

Per-item minimum confidence in [0, 1]. Validator scores recall vs this.

***

### KnowledgeItem

**`Experimental`**

Knowledge item emitted by the researcher.

Profile-local type. When agent-knowledge promotes `KnowledgeClaim` →
top-level `KnowledgeItem` substrate-wide, these fields collapse 1:1.

#### Properties

##### id

> **id**: `string`

**`Experimental`**

##### namespace

> **namespace**: `string`

**`Experimental`**

Multi-tenant scope. MUST equal `task.knowledgeNamespace`.

##### claim

> **claim**: `string`

**`Experimental`**

The factual claim, in the researcher's words.

##### evidence

> **evidence**: `object`[]

**`Experimental`**

Provenance — at least one entry required.

###### source

> **source**: `string`

###### quote?

> `optional` **quote?**: `string`

###### url?

> `optional` **url?**: `string`

###### capturedAt

> **capturedAt**: `number`

##### confidence

> **confidence**: `number`

**`Experimental`**

Researcher's self-reported confidence in [0, 1].

##### supersedes?

> `optional` **supersedes?**: `string`[]

**`Experimental`**

Prior item ids this supersedes (chain).

##### retractedAt?

> `optional` **retractedAt?**: `number`

**`Experimental`**

Set if the agent is retracting an earlier item. Unix ms.

##### authoredBy

> **authoredBy**: `object`

**`Experimental`**

###### kind

> **kind**: `"agent"` \| `"human"`

###### id

> **id**: `string`

***

### ResearchOutput

**`Experimental`**

Researcher output. Required fields are typed; optional fields preserve
the agent's free-form intelligence (`notes`, `raw`). The validator
enforces the typed minimum.

#### Properties

##### items

> **items**: [`KnowledgeItem`](#knowledgeitem)[]

**`Experimental`**

##### citations

> **citations**: `object`[]

**`Experimental`**

###### url

> **url**: `string`

###### quote

> **quote**: `string`

###### confidence

> **confidence**: `number`

##### proposedWrites

> **proposedWrites**: [`KnowledgeUpdate`](#knowledgeupdate)[]

**`Experimental`**

##### gaps?

> `optional` **gaps?**: `string`[]

**`Experimental`**

##### notes?

> `optional` **notes?**: `string`

**`Experimental`**

##### raw?

> `optional` **raw?**: `unknown`

**`Experimental`**

Anything the agent emitted beyond the typed fields.

***

### ResearcherProfileOptions

**`Experimental`**

Options for the source-grounded researcher profile preset.

#### Properties

##### profile

> **profile**: `AgentProfile`

**`Experimental`**

Caller-owned exact harness/provider/model identity.

##### systemPrompt?

> `optional` **systemPrompt?**: `string`

**`Experimental`**

Custom system prompt replacement. Default = built-in researcher preset.

##### name?

> `optional` **name?**: `string`

**`Experimental`**

Stable name for `AgentRunSpec.name`. Default = `profile.name`.

##### citationDensityMin?

> `optional` **citationDensityMin?**: `number`

**`Experimental`**

Default 0.7. Minimum (citations with quote) / items ratio for `valid=true`.
Below this floor, citation_density scores < 1 and the item set is gated.

***

### UiFindingScreenshot

Pointer to a screenshot referenced by a finding (workspace-relative path).

#### Properties

##### path

> **path**: `string`

##### viewport?

> `optional` **viewport?**: `string`

##### label?

> `optional` **label?**: `string`

***

### UiFinding

A single UI audit finding — the unit of work a contributor can act on.

Every field except the documented optionals is required. The auditor
validator + writer hard-fail on missing screenshot evidence, missing
lens, missing title, etc.

#### Properties

##### id?

> `optional` **id?**: `number`

Monotonic id assigned by the writer when persisting. Optional in-transit.

##### title

> **title**: `string`

##### lens

> **lens**: [`UiLens`](#uilens)

##### severity

> **severity**: [`UiFindingSeverity`](#uifindingseverity)

##### route

> **route**: `string`

Logical route the finding was observed on (e.g. `home`, `checkout-step-2`).

##### url?

> `optional` **url?**: `string`

Fully qualified URL the finding was observed at.

##### viewport?

> `optional` **viewport?**: `string`

Viewport string the offending capture was taken at (e.g. `1280x800`).

##### selector?

> `optional` **selector?**: `string`

CSS selector pinning the offending element, when one can be identified.

##### observation

> **observation**: `string`

1–3 sentences describing what the screenshot shows that is wrong.

##### impact

> **impact**: `string`

Who is affected and how.

##### suggestedFix

> **suggestedFix**: `string`

A specific change a contributor could apply without asking back.

##### reproSteps?

> `optional` **reproSteps?**: `string`

Optional explicit reproduction steps. Writer synthesizes from route/url/selector when omitted.

##### tags?

> `optional` **tags?**: readonly `string`[]

Free-form tags.

##### screenshots

> **screenshots**: readonly [`UiFindingScreenshot`](#uifindingscreenshot)[]

Screenshot references — must be non-empty for actionable findings.

##### similarTo?

> `optional` **similarTo?**: readonly `number`[]

Cross-references to similar findings already on file, by id.

##### createdAt?

> `optional` **createdAt?**: `string`

ISO-8601 creation timestamp set by the writer when persisted.

***

### UiAuditViewport

**`Experimental`**

#### Properties

##### width

> **width**: `number`

**`Experimental`**

##### height

> **height**: `number`

**`Experimental`**

***

### UiAuditCaptureRequest

**`Experimental`**

#### Properties

##### route

> **route**: `string`

**`Experimental`**

Logical route name (e.g. `home`, `checkout-step-2`). Used in screenshot
filenames and finding metadata.

##### url

> **url**: `string`

**`Experimental`**

Fully qualified URL the iteration audits.

##### viewport?

> `optional` **viewport?**: [`UiAuditViewport`](#uiauditviewport)

**`Experimental`**

Default `{ width: 1280, height: 800 }`.

##### fullPage?

> `optional` **fullPage?**: `boolean`

**`Experimental`**

Default `false`.

##### waitFor?

> `optional` **waitFor?**: `string`

**`Experimental`**

CSS selector to wait for before capturing.

##### waitMs?

> `optional` **waitMs?**: `number`

**`Experimental`**

Extra milliseconds to wait after navigation settles. Default `500`.

##### elementSelector?

> `optional` **elementSelector?**: `string`

**`Experimental`**

Optional CSS selector — capture only the matched element.

##### label?

> `optional` **label?**: `string`

**`Experimental`**

Optional human-readable label appended to the screenshot filename.

***

### UiAuditTask

**`Experimental`**

One iteration's task: audit a single (lens × route) pair, capturing the
surfaces the lens needs.

`captures` lists the screenshots to take BEFORE the judge is invoked.
The judge sees all captures from this iteration plus the lens-specific
brief.

#### Properties

##### lens

> **lens**: [`UiLens`](#uilens)

**`Experimental`**

The audit lens that scopes which findings are valid this iteration.

##### captures

> **captures**: readonly [`UiAuditCaptureRequest`](#uiauditcapturerequest)[]

**`Experimental`**

Required captures. Order is preserved; index 0 is the primary frame.

##### productContext?

> `optional` **productContext?**: `string`

**`Experimental`**

Free-form context the consumer wants the judge to know about (product
name, target audience, copy tone). Surfaced as a prompt prelude.

##### knownFindingIds?

> `optional` **knownFindingIds?**: readonly `number`[]

**`Experimental`**

IDs of findings already on file across earlier iterations. The judge
uses these to mark cross-references via `similarTo` instead of filing
pile-on duplicates.

***

### UiAuditCapture

**`Experimental`**

#### Properties

##### path

> **path**: `string`

**`Experimental`**

Workspace-relative path to the screenshot file.

##### viewport

> **viewport**: `string`

**`Experimental`**

##### fullPage

> **fullPage**: `boolean`

**`Experimental`**

##### elementSelector?

> `optional` **elementSelector?**: `string`

**`Experimental`**

##### label?

> `optional` **label?**: `string`

**`Experimental`**

##### route

> **route**: `string`

**`Experimental`**

##### url

> **url**: `string`

**`Experimental`**

##### capturedAt

> **capturedAt**: `string`

**`Experimental`**

Wall-clock when the capture completed.

***

### UiAuditOutput

**`Experimental`**

Output of one iteration. `findings` is the headline payload; `captures`
is the screenshot manifest the writer needs to link evidence. `notes`
carries judge commentary that didn't rise to a finding.

#### Properties

##### lens

> **lens**: [`UiLens`](#uilens)

**`Experimental`**

##### findings

> **findings**: [`UiFinding`](#uifinding)[]

**`Experimental`**

##### captures

> **captures**: [`UiAuditCapture`](#uiauditcapture)[]

**`Experimental`**

##### notes?

> `optional` **notes?**: `string`

**`Experimental`**

Optional judge commentary (debug / triage aid).

## Type Aliases

### ResearchSource

> **ResearchSource** = `"web"` \| `"corpus"` \| `"twitter"` \| `"github"` \| `"docs"`

**`Experimental`**

Source families a researcher profile may prefer for a task. One owner: the delegation
 vocabulary (`DelegateResearchArgs.sources`) re-exports this type rather than restating it.

***

### KnowledgeUpdate

> **KnowledgeUpdate** = \{ `kind`: `"insert"`; `namespace`: `string`; `item`: [`KnowledgeItem`](#knowledgeitem); \} \| \{ `kind`: `"supersede"`; `namespace`: `string`; `previousId`: `string`; `item`: [`KnowledgeItem`](#knowledgeitem); \} \| \{ `kind`: `"retract"`; `namespace`: `string`; `itemId`: `string`; `reason`: `string`; \}

**`Experimental`**

A proposed write to the knowledge base. The profile does NOT apply
these — the caller decides.

***

### UiLens

> **UiLens** = `"consistency"` \| `"hierarchy"` \| `"layout"` \| `"ux-flow"` \| `"duplication"` \| `"accessibility"` \| `"responsive"` \| `"states"` \| `"content"` \| `"interaction"` \| `"performance-perceived"` \| `"other"`

Canonical audit lenses. Each lens scopes a finding to a single class of
problem so a single audit pass can iterate them without pile-on findings
under a generic label.

***

### UiFindingSeverity

> **UiFindingSeverity** = `"low"` \| `"med"` \| `"high"` \| `"critical"`

Severity scale.
  - `critical` — blocks a core task or is an accessibility blocker.
  - `high`     — confusing, broken-looking, or noticeable friction.
  - `med`      — visible polish issue, would be caught in code review.
  - `low`      — nitpick worth fixing eventually.

## Variables

### graphDesignerSkillSources

> `const` **graphDesignerSkillSources**: `Readonly`\<\{ `graph-designer`: `"https://github.com/tangle-network/agent-runtime/blob/main/skills/graph-designer/SKILL.md"`; `agent-graphs`: `"https://github.com/tangle-network/agent-runtime/blob/main/skills/agent-graphs/SKILL.md"`; `be-ambitious`: `"https://github.com/tangle-network/agent-runtime/blob/main/skills/be-ambitious/SKILL.md"`; \}\>

Canonical owners of the separately bundled designer capabilities.

***

### SHARED\_AUDITOR\_RULES

> `const` **SHARED\_AUDITOR\_RULES**: `string`

**`Experimental`**

Cross-lens rules injected into every UI audit iteration: finding quality standards and scope limits.

***

### LENS\_BRIEFS

> `const` **LENS\_BRIEFS**: `Record`\<[`UiLens`](#uilens), `string`\>

**`Experimental`**

Per-lens auditor briefs: concrete signals to look for and cross-lens distinctions to respect.

## Functions

### graphDesignerSkills()

> **graphDesignerSkills**(): `AgentProfileResourceRef`[]

Read this installation's bundled skills without depending on a user's skill installation.
 Self-resolution follows the public profiles entry in source checkouts and packed installs.

#### Returns

`AgentProfileResourceRef`[]

***

### graphDesignerProfile()

> **graphDesignerProfile**(`options`): `AgentProfile`

Compose graph design capabilities onto a complete execution profile; the skills remain
 distinct resources carried through the normal profile materializer.

#### Parameters

##### options

[`GraphDesignerProfileOptions`](#graphdesignerprofileoptions)

#### Returns

`AgentProfile`

***

### researcherProfile()

> **researcherProfile**(`options`): `object`

**`Experimental`**

Build a source-grounded researcher profile with output parsing and validation.

#### Parameters

##### options

[`ResearcherProfileOptions`](#researcherprofileoptions) & `object`

#### Returns

`object`

##### profile

> **profile**: `AgentProfile`

##### taskToPrompt

> **taskToPrompt**: (`task`) => `string`

###### Parameters

###### task

[`ResearchTask`](#researchtask)

###### Returns

`string`

##### output

> **output**: [`OutputAdapter`](runtime.md#outputadapter)\<[`ResearchOutput`](#researchoutput)\>

##### validator

> **validator**: [`Validator`](runtime.md#validator-4)\<[`ResearchOutput`](#researchoutput)\>

##### agentRunSpec

> **agentRunSpec**: [`AgentRunSpec`](runtime.md#agentrunspec)\<[`ResearchTask`](#researchtask)\>

***

### buildAuditorSystemPrompt()

> **buildAuditorSystemPrompt**(`lens`): `string`

**`Experimental`**

Build a system prompt for a single auditor iteration.

#### Parameters

##### lens

[`UiLens`](#uilens)

#### Returns

`string`

***

### parseAuditorEvents()

> **parseAuditorEvents**(`events`): [`UiAuditOutput`](#uiauditoutput)

**`Experimental`**

Parse raw `SandboxEvent` emissions from an audit iteration into structured `UiAuditOutput`.

#### Parameters

##### events

`SandboxEvent`[]

#### Returns

[`UiAuditOutput`](#uiauditoutput)
