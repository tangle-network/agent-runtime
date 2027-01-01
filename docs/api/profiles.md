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

## Type Aliases

### ResearchSource

> **ResearchSource** = `"web"` \| `"corpus"` \| `"twitter"` \| `"github"` \| `"docs"`

**`Experimental`**

Source families a researcher profile may prefer for a task.

***

### KnowledgeUpdate

> **KnowledgeUpdate** = \{ `kind`: `"insert"`; `namespace`: `string`; `item`: [`KnowledgeItem`](#knowledgeitem); \} \| \{ `kind`: `"supersede"`; `namespace`: `string`; `previousId`: `string`; `item`: [`KnowledgeItem`](#knowledgeitem); \} \| \{ `kind`: `"retract"`; `namespace`: `string`; `itemId`: `string`; `reason`: `string`; \}

**`Experimental`**

A proposed write to the knowledge base. The profile does NOT apply
these — the caller decides.

## Variables

### graphDesignerSkillSources

> `const` **graphDesignerSkillSources**: `Readonly`\<\{ `graph-designer`: `"https://github.com/tangle-network/agent-runtime/blob/main/skills/graph-designer/SKILL.md"`; `agent-graphs`: `"https://github.com/tangle-network/agent-runtime/blob/main/skills/agent-graphs/SKILL.md"`; `be-ambitious`: `"https://github.com/tangle-network/agent-runtime/blob/main/skills/be-ambitious/SKILL.md"`; \}\>

Canonical owners of the separately bundled designer capabilities.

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
