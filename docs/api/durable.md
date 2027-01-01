[**@tangle-network/agent-runtime**](README.md)

***

[@tangle-network/agent-runtime](README.md) / durable

# durable

## Classes

### DerivationValidationError

The caller passed the ledger something invalid: a malformed request, option or object name.
`code` is `'validation'`, as on agent-eval's `ValidationError`, which this class does not extend:
the `/derive` entry loads no agent-eval code.

#### Extends

- `Error`

#### Constructors

##### Constructor

> **new DerivationValidationError**(`message`): [`DerivationValidationError`](#derivationvalidationerror)

###### Parameters

###### message

`string`

###### Returns

[`DerivationValidationError`](#derivationvalidationerror)

###### Overrides

`Error.constructor`

#### Properties

##### code

> `readonly` **code**: `"validation"`

***

### DerivationFailure

Throw from a transform to classify its failure. Anything else thrown is `transient`.

#### Extends

- `Error`

#### Constructors

##### Constructor

> **new DerivationFailure**(`kind`, `errorClass`, `message`, `options?`): [`DerivationFailure`](#derivationfailure)

###### Parameters

###### kind

[`DerivationFailureKind`](#derivationfailurekind)

###### errorClass

`string`

###### message

`string`

###### options?

###### cause?

`unknown`

###### Returns

[`DerivationFailure`](#derivationfailure)

###### Overrides

`Error.constructor`

#### Properties

##### kind

> `readonly` **kind**: [`DerivationFailureKind`](#derivationfailurekind)

##### errorClass

> `readonly` **errorClass**: `string`

***

### FileObserverJournal

Durable, append-only third-person history for one concrete Runtime execution.
It consumes Runtime's existing hook stream and does not participate in execution
decisions. A broken observer therefore cannot change what an agent is allowed to do.

The write discipline deliberately matches `FileSpawnJournal`: serialized appends,
torn-tail recovery, short-write handling, and fsync before acknowledgement. One
execution owns one journal file; higher-level pursuit aggregation joins isolated
journals by `pursuitId` instead of making independent processes share a write head.

#### Implements

- [`ObserverJournal`](#observerjournal)

#### Constructors

##### Constructor

> **new FileObserverJournal**(`path`, `pursuitId`): [`FileObserverJournal`](#fileobserverjournal)

###### Parameters

###### path

`string`

###### pursuitId

`string`

###### Returns

[`FileObserverJournal`](#fileobserverjournal)

#### Properties

##### path

> `readonly` **path**: `string`

##### pursuitId

> `readonly` **pursuitId**: `string`

#### Methods

##### open()

> `static` **open**(`path`): `Promise`\<[`FileObserverJournal`](#fileobserverjournal) \| `undefined`\>

Open existing committed history by its recorded identity; never creates a file.

###### Parameters

###### path

`string`

###### Returns

`Promise`\<[`FileObserverJournal`](#fileobserverjournal) \| `undefined`\>

##### hooks()

> **hooks**(): [`RuntimeHooks`](index.md#runtimehooks)

###### Returns

[`RuntimeHooks`](index.md#runtimehooks)

###### Implementation of

[`ObserverJournal`](#observerjournal).[`hooks`](#hooks-1)

##### appendEvent()

> **appendEvent**(`event`): `Promise`\<[`ObserverRecord`](#observerrecord)\>

###### Parameters

###### event

[`RuntimeHookEvent`](index.md#runtimehookevent)

###### Returns

`Promise`\<[`ObserverRecord`](#observerrecord)\>

###### Implementation of

[`ObserverJournal`](#observerjournal).[`appendEvent`](#appendevent)

##### appendDecision()

> **appendDecision**(`point`): `Promise`\<[`ObserverRecord`](#observerrecord)\>

###### Parameters

###### point

[`RuntimeDecisionPoint`](#runtimedecisionpoint)

###### Returns

`Promise`\<[`ObserverRecord`](#observerrecord)\>

###### Implementation of

[`ObserverJournal`](#observerjournal).[`appendDecision`](#appenddecision)

##### read()

> **read**(): `Promise`\<readonly [`ObserverRecord`](#observerrecord)[]\>

###### Returns

`Promise`\<readonly [`ObserverRecord`](#observerrecord)[]\>

###### Implementation of

[`ObserverJournal`](#observerjournal).[`read`](#read-2)

***

### NoSettleRecordError

The directory has no settle record, so there is no settled run to reconcile.

#### Extends

- `Error`

#### Constructors

##### Constructor

> **new NoSettleRecordError**(`runDir`): [`NoSettleRecordError`](#nosettlerecorderror)

###### Parameters

###### runDir

`string`

###### Returns

[`NoSettleRecordError`](#nosettlerecorderror)

###### Overrides

`Error.constructor`

#### Properties

##### runDir

> `readonly` **runDir**: `string`

***

### RunDirectoryLockedError

The directory is held by a live process. `holder` is what that process recorded.

#### Extends

- `Error`

#### Constructors

##### Constructor

> **new RunDirectoryLockedError**(`path`, `holder`): [`RunDirectoryLockedError`](#rundirectorylockederror)

###### Parameters

###### path

`string`

###### holder

[`RunDirectoryLockHolder`](#rundirectorylockholder)

###### Returns

[`RunDirectoryLockedError`](#rundirectorylockederror)

###### Overrides

`Error.constructor`

#### Properties

##### path

> `readonly` **path**: `string`

##### holder

> `readonly` **holder**: [`RunDirectoryLockHolder`](#rundirectorylockholder)

***

### SettledRunDirectoryError

The directory already holds a settle record, so the run it records must not be re-entered.

#### Extends

- `Error`

#### Constructors

##### Constructor

> **new SettledRunDirectoryError**(`path`, `recordedRunId`, `requestedRunId`): [`SettledRunDirectoryError`](#settledrundirectoryerror)

###### Parameters

###### path

`string`

###### recordedRunId

`string`

###### requestedRunId

`string`

###### Returns

[`SettledRunDirectoryError`](#settledrundirectoryerror)

###### Overrides

`Error.constructor`

#### Properties

##### path

> `readonly` **path**: `string`

##### recordedRunId

> `readonly` **recordedRunId**: `string`

The root of the recorded run, which is its `runId`.

***

### SupervisePursuitError

A failed Runtime execution whose complete third-person projection was retained.

#### Extends

- `Error`

#### Constructors

##### Constructor

> **new SupervisePursuitError**(`cause`, `pursuit`, `observerPath`, `failurePath`): [`SupervisePursuitError`](#supervisepursuiterror)

###### Parameters

###### cause

`unknown`

###### pursuit

[`PursuitProjection`](#pursuitprojection)

###### observerPath

`string`

###### failurePath

`string`

###### Returns

[`SupervisePursuitError`](#supervisepursuiterror)

###### Overrides

`Error.constructor`

#### Properties

##### pursuit

> `readonly` **pursuit**: [`PursuitProjection`](#pursuitprojection)

##### observerPath

> `readonly` **observerPath**: `string`

##### failurePath

> `readonly` **failurePath**: `string`

`failure.json` in the run directory: the record of this throw.

***

### RunParkedError

A resumable wait, with no terminal result or failure. Catch it and let the coordinator exit.

#### Extends

- `Error`

#### Constructors

##### Constructor

> **new RunParkedError**(`runId`, `parking`): [`RunParkedError`](#runparkederror)

###### Parameters

###### runId

`string`

###### parking

[`RunParkingRecord`](#runparkingrecord)

###### Returns

[`RunParkedError`](#runparkederror)

###### Overrides

`Error.constructor`

#### Properties

##### runId

> `readonly` **runId**: `string`

##### parking

> `readonly` **parking**: [`RunParkingRecord`](#runparkingrecord)

## Interfaces

### ChatStreamEvent

The NDJSON line protocol every product chat client already speaks.

#### Properties

##### type

> **type**: `string`

##### data?

> `optional` **data?**: `Record`\<`string`, `unknown`\>

***

### ChatTurnIdentity

Identity of a chat turn. `tenantId` is the workspace id for workspace-
 scoped products and the user id for session-scoped products.

#### Properties

##### tenantId

> **tenantId**: `string`

##### sessionId

> **sessionId**: `string`

Thread / session id.

##### userId

> **userId**: `string`

##### turnIndex

> **turnIndex**: `number`

Monotonic 0-based turn index within the session.

***

### ChatTurnProducer

The live side of a turn returned by the product's `produce` hook.

#### Type Parameters

##### TEvent

`TEvent` *extends* [`ChatStreamEvent`](#chatstreamevent) = [`ChatStreamEvent`](#chatstreamevent)

#### Properties

##### stream

> **stream**: `AsyncGenerator`\<`TEvent`, `void`, `unknown`\>

The turn's events. The engine emits completion after persistence.

#### Methods

##### finalText()

> **finalText**(): `string`

The turn's final assistant text. Read once, after `stream` drains.

###### Returns

`string`

***

### ChatTurnHooks

Product callbacks invoked while one chat turn runs.

#### Methods

##### produce()

> **produce**(): [`ChatTurnProducer`](#chatturnproducer)

Build the backend stream. The engine forwards nonterminal events and
 reads `finalText()` once the stream drains. Reported errors fail the turn.

###### Returns

[`ChatTurnProducer`](#chatturnproducer)

##### persistAssistantMessage()

> **persistAssistantMessage**(`input`): `Promise`\<`void`\>

Persist the assistant message to the product's own store. Called
 once, after drain, with the assembled (transform-applied) text.

###### Parameters

###### input

###### identity

[`ChatTurnIdentity`](#chatturnidentity)

###### finalText

`string`

###### Returns

`Promise`\<`void`\>

##### onTurnComplete()?

> `optional` **onTurnComplete**(`input`): `Promise`\<`void`\>

Optional post-processing for proposals, citations, or credit metering.
 Errors are logged without failing a turn that already streamed.

###### Parameters

###### input

###### identity

[`ChatTurnIdentity`](#chatturnidentity)

###### finalText

`string`

###### Returns

`Promise`\<`void`\>

##### onEvent()?

> `optional` **onEvent**(`event`): `void` \| `Promise`\<`void`\>

Optional per-event side channel, such as a Durable Object broadcast.
 Runs for every emitted event, including the lifecycle envelope.
 Errors are logged without breaking the chat stream.

###### Parameters

###### event

[`ChatStreamEvent`](#chatstreamevent)

###### Returns

`void` \| `Promise`\<`void`\>

##### transformFinalText()?

> `optional` **transformFinalText**(`text`): `string` \| `Promise`\<`string`\>

Optional pre-persist transform of the final text (e.g. PII
 redaction). Affects only what is persisted; the live stream is
 never altered.

###### Parameters

###### text

`string`

###### Returns

`string` \| `Promise`\<`string`\>

##### traceFlush()?

> `optional` **traceFlush**(): `Promise`\<`void`\>

Optional trace flush. Handed to `waitUntil` so the worker stays alive
 until export completes.

###### Returns

`Promise`\<`void`\>

***

### RunChatTurnInput

Inputs for one streamed product chat turn.

#### Properties

##### identity

> **identity**: [`ChatTurnIdentity`](#chatturnidentity)

##### hooks

> **hooks**: [`ChatTurnHooks`](#chatturnhooks)

##### waitUntil?

> `optional` **waitUntil?**: (`p`) => `void`

Worker liveness hook. When omitted, trace flush is awaited inline
 before the stream closes.

###### Parameters

###### p

`Promise`\<`unknown`\>

###### Returns

`void`

##### log?

> `optional` **log?**: (`message`, `meta?`) => `void`

Structured logger for swallowed hook errors. Defaults to
 `console.error` so failures surface without product wiring.

###### Parameters

###### message

`string`

###### meta?

`Record`\<`string`, `unknown`\>

###### Returns

`void`

***

### ChatTurnResult

HTTP response values returned for one chat turn.

#### Properties

##### body

> **body**: `ReadableStream`\<`Uint8Array`\<`ArrayBufferLike`\>\>

NDJSON body to return as the platform `Response` body.

##### contentType

> **contentType**: `"application/x-ndjson"`

Content type for the response.

***

### DerivationEdge

One declared input edge: the input's name within the transform, its content digest and role,
 and the derivation that produced it when the claimant named one.

#### Properties

##### key

> `readonly` **key**: `string`

##### name

> `readonly` **name**: `string`

##### digest

> `readonly` **digest**: `string`

##### role

> `readonly` **role**: [`DerivationInputRole`](#derivationinputrole)

##### producer?

> `readonly` `optional` **producer?**: `string`

***

### DerivationOutputRow

One published output: the inline result (`name: 'result'`) or a bulk object in the object
 store, named by the transform. `ref` is the object store's locator, as JSON.

#### Properties

##### key

> `readonly` **key**: `string`

##### name

> `readonly` **name**: `string`

##### digest

> `readonly` **digest**: `string`

##### byteLength?

> `readonly` `optional` **byteLength?**: `number`

##### ref?

> `readonly` `optional` **ref?**: `unknown`

***

### StoredDerivation

A derivation row exactly as stored. JSON columns are parsed.

#### Properties

##### key

> `readonly` **key**: `string`

##### transformId

> `readonly` **transformId**: `string`

##### transformKind

> `readonly` **transformKind**: `string`

##### codeDigest

> `readonly` **codeDigest**: `string`

##### modelId?

> `readonly` `optional` **modelId?**: `string`

##### state

> `readonly` **state**: [`DerivationState`](#derivationstate)

##### owner

> `readonly` **owner**: `string`

##### fence

> `readonly` **fence**: `number`

##### pulse

> `readonly` **pulse**: `number`

##### leaseMs

> `readonly` **leaseMs**: `number`

##### attempts

> `readonly` **attempts**: `number`

##### failure?

> `readonly` `optional` **failure?**: `unknown`

The last failure: sticky when `state` is `failed`, informational when `open`.

##### result?

> `readonly` `optional` **result?**: `unknown`

##### resultDigest?

> `readonly` `optional` **resultDigest?**: `string`

##### record?

> `readonly` `optional` **record?**: `unknown`

##### createdAt

> `readonly` **createdAt**: `string`

##### updatedAt

> `readonly` **updatedAt**: `string`

***

### DerivationClaimRow

The fields a claim writes when it creates a derivation row.

#### Properties

##### key

> `readonly` **key**: `string`

##### transformId

> `readonly` **transformId**: `string`

##### transformKind

> `readonly` **transformKind**: `string`

##### codeDigest

> `readonly` **codeDigest**: `string`

##### modelId?

> `readonly` `optional` **modelId?**: `string`

##### owner

> `readonly` **owner**: `string`

##### leaseMs

> `readonly` **leaseMs**: `number`

##### at

> `readonly` **at**: `string`

##### inputs

> `readonly` **inputs**: readonly `Omit`\<[`DerivationEdge`](#derivationedge), `"key"`\>[]

***

### DerivationFencedWrite

A fenced write: it changes the row only while `owner` still holds `fence` and the row runs.

#### Properties

##### key

> `readonly` **key**: `string`

##### fence

> `readonly` **fence**: `number`

##### owner

> `readonly` **owner**: `string`

##### at

> `readonly` **at**: `string`

***

### DerivationClosureOptions

Options for a lineage closure. `roles` limits which input edges the walk follows.

#### Properties

##### roles?

> `readonly` `optional` **roles?**: readonly [`DerivationInputRole`](#derivationinputrole)[]

***

### DerivationStore

Where a derivation ledger keeps its rows. Every write that changes a running row is a
compare-and-set on `(key, fence, owner)`, so a holder that lost its lease cannot publish, fail
or release a key another holder now owns. Outputs are staged under the writer's fence and are
visible only once the row is `done` under that same fence.

`createSqliteDerivationStore` and `createPostgresDerivationStore` implement it over the
deployment's own `SqlAdapter`. A host whose own rows must appear together with a derivation
tags them with the derivation key and fence and reads them joined to a `done` row of that fence,
the rule this store applies to its own outputs.

#### Methods

##### read()

> **read**(`key`): `Promise`\<[`StoredDerivation`](#storedderivation) \| `undefined`\>

The row for `key`, or undefined.

###### Parameters

###### key

`string`

###### Returns

`Promise`\<[`StoredDerivation`](#storedderivation) \| `undefined`\>

##### claim()

> **claim**(`row`): `Promise`\<\{ `claimed`: `true`; `fence`: `number`; \} \| \{ `claimed`: `false`; `current`: [`StoredDerivation`](#storedderivation); \}\>

Insert the input edges and a `running` row at fence 1 owned by `row.owner`. Returns the
 fence when this call created the row, or the row that already exists.

###### Parameters

###### row

[`DerivationClaimRow`](#derivationclaimrow)

###### Returns

`Promise`\<\{ `claimed`: `true`; `fence`: `number`; \} \| \{ `claimed`: `false`; `current`: [`StoredDerivation`](#storedderivation); \}\>

##### takeover()

> **takeover**(`input`): `Promise`\<`number` \| `undefined`\>

Take over a row observed in `state` at `fence` and `pulse`: an `open` row at once, a
 `running` row only after its holder made no progress for its lease. The new owner holds
 `fence + 1`. Returns the new fence, or undefined when the row moved since it was observed.

###### Parameters

###### input

###### key

`string`

###### owner

`string`

###### state

`"running"` \| `"open"`

###### fence

`number`

###### pulse

`number`

###### leaseMs

`number`

###### at

`string`

###### Returns

`Promise`\<`number` \| `undefined`\>

##### heartbeat()

> **heartbeat**(`write`): `Promise`\<`boolean`\>

Advance the holder's progress counter, and the attempt count when `attempt` is set. False
 when the holder no longer owns the fence.

###### Parameters

###### write

[`DerivationFencedWrite`](#derivationfencedwrite) & `object`

###### Returns

`Promise`\<`boolean`\>

##### stageOutputs()

> **stageOutputs**(`key`, `fence`, `outputs`): `Promise`\<`void`\>

Stage outputs under the writer's fence. Staged outputs stay invisible until `publish`.

###### Parameters

###### key

`string`

###### fence

`number`

###### outputs

readonly `Omit`\<[`DerivationOutputRow`](#derivationoutputrow), `"key"`\>[]

###### Returns

`Promise`\<`void`\>

##### publish()

> **publish**(`write`): `Promise`\<`boolean`\>

Make the result and the outputs staged under `fence` visible: `running` to `done`.

###### Parameters

###### write

[`DerivationFencedWrite`](#derivationfencedwrite) & `object`

###### Returns

`Promise`\<`boolean`\>

##### reopen()

> **reopen**(`input`): `Promise`\<`boolean`\>

Move a `failed` row to `open`, keeping its failure as information. False when the row is not
 `failed`.

###### Parameters

###### input

###### key

`string`

###### at

`string`

###### Returns

`Promise`\<`boolean`\>

##### settle()

> **settle**(`write`): `Promise`\<`boolean`\>

End the holder's claim: `failed` keeps the failure sticky; `open` releases the key.

###### Parameters

###### write

[`DerivationFencedWrite`](#derivationfencedwrite) & `object`

###### Returns

`Promise`\<`boolean`\>

##### inputs()

> **inputs**(`key`): `Promise`\<[`DerivationEdge`](#derivationedge)[]\>

What `key` read: its input edges, once its row exists.

###### Parameters

###### key

`string`

###### Returns

`Promise`\<[`DerivationEdge`](#derivationedge)[]\>

##### readers()

> **readers**(`digest`, `options?`): `Promise`\<[`DerivationEdge`](#derivationedge)[]\>

Which derivations read `digest`, optionally only through some roles.

###### Parameters

###### digest

`string`

###### options?

[`DerivationClosureOptions`](#derivationclosureoptions)

###### Returns

`Promise`\<[`DerivationEdge`](#derivationedge)[]\>

##### outputs()

> **outputs**(`key`): `Promise`\<[`DerivationOutputRow`](#derivationoutputrow)[]\>

The visible outputs of a `done` derivation, the inline result included.

###### Parameters

###### key

`string`

###### Returns

`Promise`\<[`DerivationOutputRow`](#derivationoutputrow)[]\>

##### producers()

> **producers**(`digest`): `Promise`\<`string`[]\>

Which `done` derivations published `digest`.

###### Parameters

###### digest

`string`

###### Returns

`Promise`\<`string`[]\>

##### descendants()

> **descendants**(`digest`, `options?`): `Promise`\<`string`[]\>

Every derivation that read `digest` or, transitively, an output of one that did. An edge that
 names its producer is followed only from that producer's outputs; one that names none is
 followed from any derivation that published its digest.

###### Parameters

###### digest

`string`

###### options?

[`DerivationClosureOptions`](#derivationclosureoptions)

###### Returns

`Promise`\<`string`[]\>

##### ancestors()

> **ancestors**(`key`, `options?`): `Promise`\<`string`[]\>

Every `done` derivation whose output `key` read, transitively, by the same edge rule.

###### Parameters

###### key

`string`

###### options?

[`DerivationClosureOptions`](#derivationclosureoptions)

###### Returns

`Promise`\<`string`[]\>

##### notify()?

> `optional` **notify**(`key`): `Promise`\<`void`\>

Wake waiters on `key` in every process. A store without cross-process notification omits
 this, and waiters poll.

###### Parameters

###### key

`string`

###### Returns

`Promise`\<`void`\>

##### subscribe()?

> `optional` **subscribe**(`listener`): `Promise`\<() => `Promise`\<`void`\>\>

Receive `notify` calls from every process. Returns the unsubscribe.

###### Parameters

###### listener

(`key`) => `void`

###### Returns

`Promise`\<() => `Promise`\<`void`\>\>

***

### SqlDerivationStoreOptions

#### Extended by

- [`PostgresDerivationStoreOptions`](#postgresderivationstoreoptions)

#### Properties

##### tablePrefix?

> `readonly` `optional` **tablePrefix?**: `string`

Table name prefix; the store owns `<prefix>_derivations`, `_derivation_inputs` and
 `_derivation_outputs`. Default `agent_derive`.

***

### PostgresDerivationStoreOptions

#### Extends

- [`SqlDerivationStoreOptions`](#sqlderivationstoreoptions)

#### Properties

##### tablePrefix?

> `readonly` `optional` **tablePrefix?**: `string`

Table name prefix; the store owns `<prefix>_derivations`, `_derivation_inputs` and
 `_derivation_outputs`. Default `agent_derive`.

###### Inherited from

[`SqlDerivationStoreOptions`](#sqlderivationstoreoptions).[`tablePrefix`](#tableprefix)

##### listen?

> `readonly` `optional` **listen?**: [`PostgresListen`](#postgreslisten)

Wakes waiters in other processes the moment a key publishes, fails or is released. Without
 it, waiters poll.

***

### DerivationTransform

#### Properties

##### id

> `readonly` **id**: `string`

Stable name of the transform, e.g. `transcribe` or `graph-node:collate`.

##### codeDigest

> `readonly` **codeDigest**: `string`

`sha256:<hex>` of the transform's code, prompt and configuration. A new digest is a new
 transform: every derivation keyed under the old one stays as it was.

##### kind

> `readonly` **kind**: [`DerivationTransformKind`](#derivationtransformkind)

##### model?

> `readonly` `optional` **model?**: `object`

The model the transform calls; required for `model`. `salt` forces a recompute under the
 same model id, for a provider that changed what the id serves.

###### id

> `readonly` **id**: `string`

###### salt?

> `readonly` `optional` **salt?**: `string`

***

### DerivationInput

#### Properties

##### name

> `readonly` **name**: `string`

The input's name within the transform. Names are unique within one request.

##### digest

> `readonly` **digest**: `string`

`sha256:<hex>` content digest of the input.

##### role?

> `readonly` `optional` **role?**: [`DerivationInputRole`](#derivationinputrole)

Default `uses`.

##### from?

> `readonly` `optional` **from?**: `string`

The key of the derivation that produced this input, when the caller knows it. It is not part
 of the key: it records provenance, so a lineage closure follows this producer and not every
 derivation that published the same digest. The first claimant's provenance is kept: a
 closure follows the chain whose computation ran, not every chain that replayed its result.

***

### DerivationRequest

#### Properties

##### transform

> `readonly` **transform**: [`DerivationTransform`](#derivationtransform)

##### inputs

> `readonly` **inputs**: readonly [`DerivationInput`](#derivationinput)[]

##### params?

> `readonly` `optional` **params?**: [`DerivationJson`](#derivationjson)

JSON parameters; part of the key. Observations carry `freshness` here.

***

### DerivationObject

A bulk output written to the ledger's object store under the running fence.

#### Properties

##### name

> `readonly` **name**: `string`

##### digest

> `readonly` **digest**: `string`

##### byteLength

> `readonly` **byteLength**: `number`

##### ref

> `readonly` **ref**: `AgentCandidateArtifactRef`

***

### DerivationRunContext

#### Properties

##### key

> `readonly` **key**: `string`

##### fence

> `readonly` **fence**: `number`

The fence this holder owns. A stale holder's publish is refused.

##### attempt

> `readonly` **attempt**: `number`

1 on the first try, counting transient retries under this fence.

##### signal

> `readonly` **signal**: `AbortSignal`

Aborts when this holder loses its lease or the caller aborts.

#### Methods

##### putObject()

> **putObject**(`name`, `bytes`): `Promise`\<[`DerivationObject`](#derivationobject)\>

Store `bytes` in the ledger's object store as output `name`. Invisible until publish.

###### Parameters

###### name

`string`

###### bytes

`Uint8Array`

###### Returns

`Promise`\<[`DerivationObject`](#derivationobject)\>

***

### DerivationRunResult

#### Properties

##### result

> `readonly` **result**: [`DerivationJson`](#derivationjson)

Small JSON result kept inline in the ledger; its digest is output `result`.

##### servedModel?

> `readonly` `optional` **servedModel?**: `string`

The model the provider says served the call, as echoed by the provider.

##### cost?

> `readonly` `optional` **cost?**: `number`

Cost of the computation in USD, when known.

##### detail?

> `readonly` `optional` **detail?**: [`DerivationJson`](#derivationjson)

Extra JSON evidence kept in the record.

##### parts?

> `readonly` `optional` **parts?**: readonly `object`[]

Digests of parts of `result` that a reader may take alone, such as each element of a list a
 later step fans out over. They publish as outputs so lineage follows a reader of one part.

***

### DerivationFailureRecord

#### Properties

##### kind

> `readonly` **kind**: [`DerivationFailureKind`](#derivationfailurekind)

##### errorClass

> `readonly` **errorClass**: `string`

##### message

> `readonly` **message**: `string`

##### attempts

> `readonly` **attempts**: `number`

##### at

> `readonly` **at**: `string`

***

### DerivationRecord

What the ledger records about the computation that published a key.

#### Properties

##### transform

> `readonly` **transform**: `object`

###### id

> `readonly` **id**: `string`

###### kind

> `readonly` **kind**: [`DerivationTransformKind`](#derivationtransformkind)

###### codeDigest

> `readonly` **codeDigest**: `string`

###### model?

> `readonly` `optional` **model?**: `object`

###### model.id

> `readonly` **id**: `string`

###### model.salt?

> `readonly` `optional` **salt?**: `string`

##### fence

> `readonly` **fence**: `number`

##### attempts

> `readonly` **attempts**: `number`

##### startedAt

> `readonly` **startedAt**: `string`

##### finishedAt

> `readonly` **finishedAt**: `string`

##### servedModel?

> `readonly` `optional` **servedModel?**: `string`

##### cost?

> `readonly` `optional` **cost?**: `number`

##### runRef?

> `readonly` `optional` **runRef?**: `string`

##### detail?

> `readonly` `optional` **detail?**: [`DerivationJson`](#derivationjson)

***

### DerivationDone

#### Properties

##### status

> `readonly` **status**: `"done"`

##### key

> `readonly` **key**: `string`

##### hit

> `readonly` **hit**: `boolean`

True when the ledger replayed a published derivation instead of computing it here.

##### result

> `readonly` **result**: [`DerivationJson`](#derivationjson)

##### resultDigest

> `readonly` **resultDigest**: `string`

##### outputs

> `readonly` **outputs**: readonly [`DerivationOutputRow`](#derivationoutputrow)[]

Every visible output, the inline result included.

##### record

> `readonly` **record**: [`DerivationRecord`](#derivationrecord)

##### fencedAttempts

> `readonly` **fencedAttempts**: `number`

How many times this caller computed the key and had its publish refused, because a
 successor took the key over or because the holder outlived its lease and fenced itself.

***

### DerivationFailed

#### Properties

##### status

> `readonly` **status**: `"failed"`

##### key

> `readonly` **key**: `string`

##### hit

> `readonly` **hit**: `boolean`

##### sticky

> `readonly` **sticky**: `boolean`

True for an `input` failure, which every later call replays.

##### failure

> `readonly` **failure**: [`DerivationFailureRecord`](#derivationfailurerecord)

***

### DerivationBudgetRefused

#### Properties

##### status

> `readonly` **status**: `"budget-refused"`

##### key

> `readonly` **key**: `string`

##### failure

> `readonly` **failure**: [`DerivationFailureRecord`](#derivationfailurerecord)

***

### DerivationPending

Another holder runs the key. Await `ready` without holding a worker, then `resume`.

#### Type Parameters

##### T

`T`

#### Properties

##### status

> `readonly` **status**: `"pending"`

##### key

> `readonly` **key**: `string`

#### Methods

##### ready()

> **ready**(`signal?`): `Promise`\<`void`\>

Resolves when the key may have moved: published, failed, released or past its lease.

###### Parameters

###### signal?

`AbortSignal`

###### Returns

`Promise`\<`void`\>

##### resume()

> **resume**(): `Promise`\<`T`\>

###### Returns

`Promise`\<`T`\>

***

### DerivationSuperseded

This caller's publish was refused: another holder took the key over after its lease.

#### Properties

##### status

> `readonly` **status**: `"superseded"`

##### key

> `readonly` **key**: `string`

##### fence

> `readonly` **fence**: `number`

***

### DerivationHeldClaim

A claim this caller holds. Its lease is kept alive until `run` or `release` ends it.

#### Properties

##### status

> `readonly` **status**: `"claimed"`

##### key

> `readonly` **key**: `string`

##### fence

> `readonly` **fence**: `number`

#### Methods

##### run()

> **run**(`run`): `Promise`\<[`DerivationBudgetRefused`](#derivationbudgetrefused) \| [`DerivationDone`](#derivationdone) \| [`DerivationFailed`](#derivationfailed) \| [`DerivationSuperseded`](#derivationsuperseded)\>

Compute, publish and end the claim.

###### Parameters

###### run

[`DerivationRun`](#derivationrun)

###### Returns

`Promise`\<[`DerivationBudgetRefused`](#derivationbudgetrefused) \| [`DerivationDone`](#derivationdone) \| [`DerivationFailed`](#derivationfailed) \| [`DerivationSuperseded`](#derivationsuperseded)\>

##### release()

> **release**(): `Promise`\<`void`\>

Give the key back unpublished, not sticky.

###### Returns

`Promise`\<`void`\>

***

### DerivationCallOptions

#### Properties

##### wait?

> `readonly` `optional` **wait?**: `"await"` \| `"yield"`

`await` (default) waits for another holder; `yield` returns a pending handle instead.

##### signal?

> `readonly` `optional` **signal?**: `AbortSignal`

##### runRef?

> `readonly` `optional` **runRef?**: `string`

Who asked, recorded with the derivation, e.g. `<runId>/<nodeId>`.

***

### DerivationLineage

#### Methods

##### inputsOf()

> **inputsOf**(`key`): `Promise`\<[`DerivationEdge`](#derivationedge)[]\>

The input edges of `key`.

###### Parameters

###### key

`string`

###### Returns

`Promise`\<[`DerivationEdge`](#derivationedge)[]\>

##### readersOf()

> **readersOf**(`digest`, `options?`): `Promise`\<[`DerivationEdge`](#derivationedge)[]\>

The derivations that read `digest`.

###### Parameters

###### digest

`string`

###### options?

[`DerivationClosureOptions`](#derivationclosureoptions)

###### Returns

`Promise`\<[`DerivationEdge`](#derivationedge)[]\>

##### outputsOf()

> **outputsOf**(`key`): `Promise`\<[`DerivationOutputRow`](#derivationoutputrow)[]\>

The visible outputs of `key`.

###### Parameters

###### key

`string`

###### Returns

`Promise`\<[`DerivationOutputRow`](#derivationoutputrow)[]\>

##### producersOf()

> **producersOf**(`digest`): `Promise`\<`string`[]\>

The published derivations that output `digest`.

###### Parameters

###### digest

`string`

###### Returns

`Promise`\<`string`[]\>

##### descendantsOf()

> **descendantsOf**(`digest`, `options?`): `Promise`\<`string`[]\>

Every derivation reachable from `digest` through inputs and published outputs.

###### Parameters

###### digest

`string`

###### options?

[`DerivationClosureOptions`](#derivationclosureoptions)

###### Returns

`Promise`\<`string`[]\>

##### ancestorsOf()

> **ancestorsOf**(`key`, `options?`): `Promise`\<`string`[]\>

Every published derivation whose output `key` read, transitively.

###### Parameters

###### key

`string`

###### options?

[`DerivationClosureOptions`](#derivationclosureoptions)

###### Returns

`Promise`\<`string`[]\>

***

### DerivationLedger

#### Properties

##### lineage

> `readonly` **lineage**: [`DerivationLineage`](#derivationlineage)

#### Methods

##### key()

> **key**(`request`): `string`

The content address of a request: what `derive` keys it by.

###### Parameters

###### request

[`DerivationRequest`](#derivationrequest)

###### Returns

`string`

##### derive()

> **derive**(`request`, `run`, `options?`): `Promise`\<[`DerivationOutcome`](#derivationoutcome)\>

Replay `request` if published, else compute it exactly once across every process.

###### Parameters

###### request

[`DerivationRequest`](#derivationrequest)

###### run

[`DerivationRun`](#derivationrun)

###### options?

[`DerivationCallOptions`](#derivationcalloptions)

###### Returns

`Promise`\<[`DerivationOutcome`](#derivationoutcome)\>

##### claim()

> **claim**(`request`, `options?`): `Promise`\<[`DerivationClaimOutcome`](#derivationclaimoutcome)\>

Two-phase form of `derive`: decide hit, hold or wait before running anything.

###### Parameters

###### request

[`DerivationRequest`](#derivationrequest)

###### options?

`Omit`\<[`DerivationCallOptions`](#derivationcalloptions), `"wait"`\>

###### Returns

`Promise`\<[`DerivationClaimOutcome`](#derivationclaimoutcome)\>

##### read()

> **read**(`key`): `Promise`\<[`StoredDerivation`](#storedderivation) \| `undefined`\>

###### Parameters

###### key

`string`

###### Returns

`Promise`\<[`StoredDerivation`](#storedderivation) \| `undefined`\>

##### readObject()

> **readObject**(`output`): `Promise`\<`Uint8Array`\<`ArrayBufferLike`\>\>

The bytes of an object output, checked against its digest.

###### Parameters

###### output

[`DerivationOutputRow`](#derivationoutputrow)

###### Returns

`Promise`\<`Uint8Array`\<`ArrayBufferLike`\>\>

##### reopen()

> **reopen**(`key`): `Promise`\<`boolean`\>

Make a key that failed stickily claimable again, so the next `derive` computes it. False when
 the key is not `failed`. For a failure whose cause was outside the key, such as a fixed
 vendor fault; a changed transform takes a new code digest instead.

###### Parameters

###### key

`string`

###### Returns

`Promise`\<`boolean`\>

##### close()

> **close**(): `Promise`\<`void`\>

Stop listening for other processes' notifications.

###### Returns

`Promise`\<`void`\>

***

### DerivationRetryPolicy

#### Properties

##### attempts?

> `readonly` `optional` **attempts?**: `number`

Tries per claim, the first included. Default 3.

##### baseMs?

> `readonly` `optional` **baseMs?**: `number`

Backoff before the second try, doubled per try. Default 500.

##### maxMs?

> `readonly` `optional` **maxMs?**: `number`

Backoff cap. Default 30000.

***

### DerivationLedgerOptions

#### Properties

##### store

> `readonly` **store**: [`DerivationStore`](#derivationstore)

##### objects?

> `readonly` `optional` **objects?**: [`AgentCandidateOutputArtifactPort`](candidate-execution.md#agentcandidateoutputartifactport)

Where `putObject` writes bulk outputs. Without it a transform can publish only its result.
 The port must address objects by content, as `createPrivateCasArtifactPort` does: every
 object of a key, and every holder's attempt, is put under the same execution id, so a port
 that locates by execution id lets one overwrite another. `readObject` checks the bytes.

##### leaseMs?

> `readonly` `optional` **leaseMs?**: `number`

A holder whose process stops heartbeating for this long may be taken over. Default 30000.
 The heartbeat proves the holder's process is alive, not that its transform progresses: a
 transform that can hang bounds itself with the call's `signal`, such as
 `AbortSignal.timeout`, which releases the key when it fires.

##### heartbeatMs?

> `readonly` `optional` **heartbeatMs?**: `number`

Heartbeat interval; at most a third of the lease. Default `leaseMs / 3`.

##### pollMs?

> `readonly` `optional` **pollMs?**: `number`

How often a waiter rereads a key when no notification arrives. Default `leaseMs / 6`.

##### retry?

> `readonly` `optional` **retry?**: [`DerivationRetryPolicy`](#derivationretrypolicy)

##### maxInlineResultBytes?

> `readonly` `optional` **maxInlineResultBytes?**: `number`

Largest inline result in UTF-8 bytes. Default 262144. Larger results belong in objects.

##### classify?

> `readonly` `optional` **classify?**: (`error`) => [`DerivationFailureKind`](#derivationfailurekind) \| `undefined`

Classify an error a transform threw. Default: a `DerivationFailure`'s kind, else transient.

###### Parameters

###### error

`unknown`

###### Returns

[`DerivationFailureKind`](#derivationfailurekind) \| `undefined`

##### now?

> `readonly` `optional` **now?**: () => `Date`

###### Returns

`Date`

***

### ObserverRecord

One immutable record in the observer plane. `sequence` is journal order, not
execution order; causal/runtime order remains available on the underlying event.
`previousDigest` + `digest` make deletion, reordering, or mutation detectable.

#### Properties

##### schemaVersion

> `readonly` **schemaVersion**: `1`

##### pursuitId

> `readonly` **pursuitId**: `string`

##### sequence

> `readonly` **sequence**: `number`

##### kind

> `readonly` **kind**: [`ObserverRecordKind`](#observerrecordkind)

##### observedAt

> `readonly` **observedAt**: `number`

##### previousDigest?

> `readonly` `optional` **previousDigest?**: `string`

##### event?

> `readonly` `optional` **event?**: [`RuntimeHookEvent`](index.md#runtimehookevent)\<`unknown`\>

##### decision?

> `readonly` `optional` **decision?**: [`RuntimeDecisionPoint`](#runtimedecisionpoint)

##### digest

> `readonly` **digest**: `string`

***

### ObserverJournal

#### Methods

##### appendEvent()

> **appendEvent**(`event`): `Promise`\<[`ObserverRecord`](#observerrecord)\>

###### Parameters

###### event

[`RuntimeHookEvent`](index.md#runtimehookevent)

###### Returns

`Promise`\<[`ObserverRecord`](#observerrecord)\>

##### appendDecision()

> **appendDecision**(`point`): `Promise`\<[`ObserverRecord`](#observerrecord)\>

###### Parameters

###### point

[`RuntimeDecisionPoint`](#runtimedecisionpoint)

###### Returns

`Promise`\<[`ObserverRecord`](#observerrecord)\>

##### read()

> **read**(): `Promise`\<readonly [`ObserverRecord`](#observerrecord)[]\>

###### Returns

`Promise`\<readonly [`ObserverRecord`](#observerrecord)[]\>

##### hooks()

> **hooks**(): [`RuntimeHooks`](index.md#runtimehooks)

###### Returns

[`RuntimeHooks`](index.md#runtimehooks)

***

### PursuitNodeUsage

One node's token usage by class. Cache and reasoning classes are absent when the provider did
not report them — absence is not zero. `tokensKnown` is `false` when work happened whose token
count no provider reported, or may still happen because the node or a node below it has not
settled. `input`/`output` are then a floor.

#### Properties

##### input

> `readonly` **input**: `number`

##### output

> `readonly` **output**: `number`

##### freshInput?

> `readonly` `optional` **freshInput?**: `number`

##### cacheRead?

> `readonly` `optional` **cacheRead?**: `number`

##### cacheWrite?

> `readonly` `optional` **cacheWrite?**: `number`

##### cacheBreakdownKnown?

> `readonly` `optional` **cacheBreakdownKnown?**: `false`

False when the observed prompt subtotal does not have a complete cache classification.

##### reasoning?

> `readonly` `optional` **reasoning?**: `number`

##### tokensKnown

> `readonly` **tokensKnown**: `boolean`

***

### PursuitNodePlatform

One node's PLATFORM consumption — box wall time, the resource a subscription seat really pays.

Kept apart from `PursuitNodeCost` because the two answer different questions and fail
independently: a seat run reports a truthful `$0` and real minutes, a caller-account run
reports real dollars and may report no minutes at all. Collapsing them into one "spend known"
figure hides which one is missing.

Absent on a node that ran no box. `boxMinutes` absent WITH the block present says a box ran and
nothing measured it — a missing measurement is never a zero.

#### Properties

##### boxMinutes?

> `readonly` `optional` **boxMinutes?**: `number`

##### boxMinutesKnown

> `readonly` **boxMinutesKnown**: `boolean`

`false` when a box ran whose time could not be closed, so `boxMinutes` is a floor.

##### provenance

> `readonly` **provenance**: `"estimated"` \| `"observed"` \| `"uncaptured"`

`observed` = the platform billed the minutes; `estimated` = Runtime derived them from the box
 lifetime it watched; `uncaptured` = a box ran and nothing measured it.

***

### PursuitNodeCost

One node's dollar cost with the provenance that decides whether it may be compared or summed.

#### Properties

##### usd

> `readonly` **usd**: `number`

##### usdKnown

> `readonly` **usdKnown**: `boolean`

##### usdEstimated?

> `readonly` `optional` **usdEstimated?**: `number`

The part of `usd` a model catalog priced because no provider receipt covered it.

##### provenance

> `readonly` **provenance**: [`PursuitCostProvenance`](#pursuitcostprovenance)

***

### PursuitNodeTiming

One node's clock. `wallMs` is `settledAt - startedAt` and is deliberately distinct from the
executor-reported `spent.ms` sums, which under-report and overlap across parallel children.
`firstTokenAt` stays absent unless a provider reports that instant; it is never inferred from
`firstOutputAt`, which is when the node first reported usage for a turn.

#### Properties

##### startedAt

> `readonly` **startedAt**: `number`

##### firstOutputAt?

> `readonly` `optional` **firstOutputAt?**: `number`

##### firstTokenAt?

> `readonly` `optional` **firstTokenAt?**: `number`

##### settledAt?

> `readonly` `optional` **settledAt?**: `number`

##### wallMs?

> `readonly` `optional` **wallMs?**: `number`

***

### PursuitRunTotals

One run's spend counted once, and each node's own share of it. `inclusive` and the entries of
`exclusiveByNode` are the two views a client needs to show a tree without double counting.
On a run's row they cover that one attempt; `pursuitRunTotals` covers all of them. A figure that
is only a floor says `tokensKnown: false` or `usdKnown: false`, as every figure does before its
run or node settles.

#### Properties

##### inclusive

> `readonly` **inclusive**: [`Spend`](runtime.md#spend-1)

Everything counted once: the root's own turns and the team of each node it spawned.

##### exclusiveByNode

> `readonly` **exclusiveByNode**: `Readonly`\<`Record`\<`string`, [`Spend`](runtime.md#spend-1)\>\>

Each node's own share, at any depth: a driver's own turns without its team, a worker's reported
spend. Keyed by node id, plus the run root when the root itself metered inference. The entries
sum to `inclusive`.

***

### PursuitRunProjection

One attempt at one concrete Runtime run: the stretch of `agent.run` lifecycle from a `before`
to the `after` or `error` that settles it. A run whose first attempt threw and whose corrected
attempt settled is two rows, so `error` names only the attempt that failed.

A `before` observed while an attempt is still open does not open another: it is a process
that resumed the run after the previous process died without a terminal record, and the row
counts it in `resumeCount`. The alternative, a row per process start, would leave the killed
process's row `running` for the rest of history.

#### Properties

##### runId

> `readonly` **runId**: `string`

##### attemptIndex

> `readonly` **attemptIndex**: `number`

Zero-based position of this attempt among the run's attempts, in journal order.

##### resumeCount

> `readonly` **resumeCount**: `number`

How many times a process resumed this attempt after a predecessor died mid-run.

##### status

> `readonly` **status**: [`PursuitStatus`](#pursuitstatus)

##### settledAt?

> `readonly` `optional` **settledAt?**: `number`

##### error?

> `readonly` `optional` **error?**: `string`

##### failure?

> `readonly` `optional` **failure?**: `Readonly`\<\{ `code`: `"unknown"` \| `"aborted"` \| `"budget-exhausted"` \| `"provider-contract"` \| `"request-rejected"` \| `"transport"` \| `"nested-recovery"` \| `"deadline-exceeded"` \| `"credential-refused"` \| `"upstream-unavailable"` \| `"retained-unobservable"` \| `"platform"` \| `"work-failed"`; `owner`: `"provider"` \| `"runtime"` \| `"unknown"` \| `"caller"` \| `"work"` \| `"platform"`; `cause`: `string`; `providerCode?`: `string`; `providerTraceId?`: `string`; `providerStatus?`: `number`; `retryAfterMs?`: `number`; `remediation?`: `Readonly`\<\{ `cause`: `"api_key_selected"` \| `"provider_unresolved"` \| `"subscription_unverified"` \| `"not_authenticated"`; `fix`: `string`; `harness`: `string`; `provider`: `string` \| `null`; \}\>; \}\>

Runtime-classified root failure; absent in legacy observer history.

##### segments?

> `readonly` `optional` **segments?**: readonly [`SeatSegment`](runtime.md#seatsegment)[]

Subscription execution of the root manager, ordered across seat changes.

##### resumeAt?

> `readonly` `optional` **resumeAt?**: `string`

##### gateDetail?

> `readonly` `optional` **gateDetail?**: `string`

Why a seat wait holds although a seat was granted, and what ends it.

##### firstSequence

> `readonly` **firstSequence**: `number`

##### lastSequence

> `readonly` **lastSequence**: `number`

##### firstObservedAt

> `readonly` **firstObservedAt**: `number`

##### lastObservedAt

> `readonly` **lastObservedAt**: `number`

##### eventCount

> `readonly` **eventCount**: `number`

##### decisionCount

> `readonly` **decisionCount**: `number`

##### targets

> `readonly` **targets**: `Readonly`\<`Record`\<`string`, `number`\>\>

##### decisions

> `readonly` **decisions**: `Readonly`\<`Record`\<`string`, `number`\>\>

##### totals

> `readonly` **totals**: [`PursuitRunTotals`](#pursuitruntotals)

##### spendGaps?

> `readonly` `optional` **spendGaps?**: readonly [`SpendGap`](runtime.md#spendgap)[]

The nodes, at any depth, whose own accounting is incomplete. Absent when there are none.

***

### PursuitNodeProjection

#### Properties

##### id

> `readonly` **id**: `string`

##### parentId?

> `readonly` `optional` **parentId?**: `string`

##### runId

> `readonly` **runId**: `string`

Node ids are scoped to this concrete Runtime tree; `(runId,id)` is identity.

##### label?

> `readonly` `optional` **label?**: `string`

##### runtime?

> `readonly` `optional` **runtime?**: `string`

The runner that executed this node — the executor's own name, not a harness guess.

##### depth?

> `readonly` `optional` **depth?**: `number`

##### assignmentId?

> `readonly` `optional` **assignmentId?**: `string`

##### successorOf?

> `readonly` `optional` **successorOf?**: `string`

The settled sibling this node replaced, as its manager's spawn named it. Absent on a node
 that replaced nothing.

##### identity?

> `readonly` `optional` **identity?**: `unknown`

##### budget?

> `readonly` `optional` **budget?**: `unknown`

##### status

> `readonly` **status**: [`PursuitStatus`](#pursuitstatus)

##### settledAt?

> `readonly` `optional` **settledAt?**: `number`

##### spent?

> `readonly` `optional` **spent?**: [`Spend`](runtime.md#spend-1)

The child work this node reported at settlement. Absent until a terminal record lands.

##### ownInference?

> `readonly` `optional` **ownInference?**: [`Spend`](runtime.md#spend-1)

The turns this node drove itself, re-homed from its nested tree. A driver below it holds its
 own, so these add up over `nodes`. A floor until the node settles. Absent when it drove no
 turns.

##### usage?

> `readonly` `optional` **usage?**: [`PursuitNodeUsage`](#pursuitnodeusage)

What this node and everything below it used. Absent until a spend record lands; the run's
 `spendGaps` then names the node.

##### cost?

> `readonly` `optional` **cost?**: [`PursuitNodeCost`](#pursuitnodecost)

What this node and everything below it cost, absent as `usage` is.

##### platform?

> `readonly` `optional` **platform?**: [`PursuitNodePlatform`](#pursuitnodeplatform)

What the node consumed on the PLATFORM. Absent on a node that ran no box.

##### timing?

> `readonly` `optional` **timing?**: [`PursuitNodeTiming`](#pursuitnodetiming)

##### attemptId?

> `readonly` `optional` **attemptId?**: `string`

The kernel-minted attempt this node's execution binding is keyed on.

##### execution?

> `readonly` `optional` **execution?**: `object`

The runner-native execution the node bound to: a request, session, run, process, or tree.

###### kind

> `readonly` **kind**: `string`

###### id

> `readonly` **id**: `string`

##### model?

> `readonly` `optional` **model?**: `string`

The model the materialization receipt names, when the runner reported one.

##### backend?

> `readonly` `optional` **backend?**: `string`

The concrete backend the profile materialized onto.

##### placement?

> `readonly` `optional` **placement?**: `Readonly`\<`Record`\<`string`, `string` \| `number` \| `boolean` \| `null`\>\>

##### modelCalls?

> `readonly` `optional` **modelCalls?**: readonly `string`[]

Model-call identifiers this node's own turns reported, in order, deduplicated.

##### materialization?

> `readonly` `optional` **materialization?**: [`ProfileMaterializationReceipt`](runtime.md#profilematerializationreceipt)

##### executionBindings?

> `readonly` `optional` **executionBindings?**: readonly [`ExecutionBindingReceipt`](runtime.md#executionbindingreceipt)[]

##### providerModel?

> `readonly` `optional` **providerModel?**: [`ProviderModelExecutionEvidence`](runtime.md#providermodelexecutionevidence)

What the provider itself reported serving, and why it is unknown when it is.

##### trace?

> `readonly` `optional` **trace?**: [`WorkerTraceEvidence`](runtime.md#workertraceevidence)

Content-addressed pointer to this node's persisted tool trace, or why there is none.

##### outRef?

> `readonly` `optional` **outRef?**: `string`

##### score?

> `readonly` `optional` **score?**: `number`

##### valid?

> `readonly` `optional` **valid?**: `boolean`

##### reason?

> `readonly` `optional` **reason?**: `string`

##### failure?

> `readonly` `optional` **failure?**: `Readonly`\<\{ `code`: `"unknown"` \| `"aborted"` \| `"budget-exhausted"` \| `"provider-contract"` \| `"request-rejected"` \| `"transport"` \| `"nested-recovery"` \| `"deadline-exceeded"` \| `"credential-refused"` \| `"upstream-unavailable"` \| `"retained-unobservable"` \| `"platform"` \| `"work-failed"`; `owner`: `"provider"` \| `"runtime"` \| `"unknown"` \| `"caller"` \| `"work"` \| `"platform"`; `cause`: `string`; `providerCode?`: `string`; `providerTraceId?`: `string`; `providerStatus?`: `number`; `retryAfterMs?`: `number`; `remediation?`: `Readonly`\<\{ `cause`: `"api_key_selected"` \| `"provider_unresolved"` \| `"subscription_unverified"` \| `"not_authenticated"`; `fix`: `string`; `harness`: `string`; `provider`: `string` \| `null`; \}\>; \}\>

##### segments?

> `readonly` `optional` **segments?**: readonly [`SeatSegment`](runtime.md#seatsegment)[]

Subscription execution of this logical child, ordered across seat changes.

##### resumeAt?

> `readonly` `optional` **resumeAt?**: `string`

##### gateDetail?

> `readonly` `optional` **gateDetail?**: `string`

Why a seat wait holds although a seat was granted, and what ends it.

##### infra?

> `readonly` `optional` **infra?**: `boolean`

##### retainedExecution?

> `readonly` `optional` **retainedExecution?**: [`RetainedExecutionState`](runtime.md#retainedexecutionstate)

Recorded by Runtime on the `agent.child` payload: `'pending'` at a retained child's
 settlement, `'released'` when root settlement destroyed its environment without recovery,
 `'release-unconfirmed'` when a final settlement closed its slot without confirming that.
 The status stays `down` — the split is a sibling fact, not a fourth status. A second
 `agent.child` for one node is already how a live-recovered child flips down→done, so the
 fold overwrites in observed order; that event's `settledAt` is the original settlement, so
 `settledAt` and `timing` do not move.

##### retainedPendingCause?

> `readonly` `optional` **retainedPendingCause?**: [`RetainedPendingCause`](#retainedpendingcause-1)

Why a retained child has no accepted result; see `RetainedPendingCause`.

##### releasedAt?

> `readonly` `optional` **releasedAt?**: `number`

When a final settlement closed a retained node's slot; absent while it is `'pending'`.

##### budgetViolation?

> `readonly` `optional` **budgetViolation?**: [`BudgetViolation`](runtime.md#budgetviolation-2)

Each channel on which the settled spend exceeded the node's reservation. The status is the
 node's own outcome: a `done` node that overspent still delivered its output.

##### firstSequence

> `readonly` **firstSequence**: `number`

##### lastSequence

> `readonly` **lastSequence**: `number`

##### firstObservedAt

> `readonly` **firstObservedAt**: `number`

##### lastObservedAt

> `readonly` **lastObservedAt**: `number`

##### eventCount

> `readonly` **eventCount**: `number`

##### turnCount

> `readonly` **turnCount**: `number`

The turns this node itself sent to a provider. An attempt refused before dispatch is not one.
 History written before `accountingOnly` was observed counts a retained lead's turn twice.

***

### PursuitProjection

#### Properties

##### pursuitId

> `readonly` **pursuitId**: `string`

##### sequence

> `readonly` **sequence**: `number`

Number of records in this concrete execution journal.

##### chainTip

> `readonly` **chainTip**: `string`

Digest-chain tip for this concrete execution journal.

##### firstObservedAt

> `readonly` **firstObservedAt**: `number`

##### lastObservedAt

> `readonly` **lastObservedAt**: `number`

##### runs

> `readonly` **runs**: readonly [`PursuitRunProjection`](#pursuitrunprojection)[]

##### nodes

> `readonly` **nodes**: readonly [`PursuitNodeProjection`](#pursuitnodeprojection)[]

##### eventCount

> `readonly` **eventCount**: `number`

##### decisionCount

> `readonly` **decisionCount**: `number`

***

### PursuitObserverDelivery

Where a pursuit's observer projection is delivered while it runs, so a run started anywhere is
findable in one place by its pursuit id.

Intelligence persists the projection on its run spine (`runtime-observer:pursuit:<pursuitId>`)
and records the id of the API key that delivered it, which joins the run to that key's spend.
Delivery is an observation, never a dependency: a refused, slow or unreachable endpoint is
reported once and the run continues exactly as it would without it.

#### Properties

##### baseUrl

> `readonly` **baseUrl**: `string`

Intelligence base URL, e.g. `https://intelligence.tangle.tools`.

##### apiKey

> `readonly` **apiKey**: `string`

Platform API key presented as the Bearer; Intelligence resolves the tenant from it.

##### subjectKey

> `readonly` **subjectKey**: `string`

The Intelligence subject (project) the pursuit belongs to.

##### subjectName?

> `readonly` `optional` **subjectName?**: `string`

##### attributes?

> `readonly` `optional` **attributes?**: `Readonly`\<`Record`\<`string`, `string`\>\>

Flat facts the caller owns about the run, recorded on the pursuit row unchanged, such as the
program and idea a registration names. Runtime neither reads nor validates their meaning.

##### intervalMs?

> `readonly` `optional` **intervalMs?**: `number`

How often a live run re-delivers its projection. Default 60 s; the last delivery is liveness.

##### timeoutMs?

> `readonly` `optional` **timeoutMs?**: `number`

Per-request bound. Default 10 s.

##### fetch?

> `readonly` `optional` **fetch?**: (`input`, `init?`) => `Promise`\<`Response`\>

###### Parameters

###### input

`string` \| `URL` \| `Request`

###### init?

`RequestInit`

###### Returns

`Promise`\<`Response`\>

***

### PursuitVersions

Continue a pursuit across versions: after each version settles, an outside judge scores it, and
the next version forks from the version the chain keeps with one change, until the stop rule
ends the chain.

#### Properties

##### judge

> `readonly` **judge**: [`VersionJudge`](#versionjudge)

Scores each settled version from outside its tree: the run's declared check
 (`declaredCheckJudge`), or any judge with a digest.

##### next

> `readonly` **next**: [`NextPursuitVersion`](#nextpursuitversion) \| `"review-of-best"`

The change the next version applies to the kept version's profile. `'review-of-best'`
 mounts the kept version's verdict under `inputs/review/`, replaces any earlier review, and
 gives the next version's continuation note the kept version's per-item verdict as its bar.

##### stop

> `readonly` **stop**: [`PursuitVersionStop`](#pursuitversionstop)

When the chain stops. Every cap is required: a chain without one is refused.

***

### PursuitVersionStop

The chain's stop rule. The chain starts no version its caps do not admit.

#### Properties

##### patience

> `readonly` **patience**: `number`

Stop after this many proposed versions in a row that did not take the lead.

##### maxVersions

> `readonly` **maxVersions**: `number`

At most this many versions, the first included. A change the chain refuses counts as one.

##### maxUsd

> `readonly` **maxUsd**: `number`

The chain's dollars: a version starts only while settled spend plus a hold for it stays
within this. A version's unknown spend counts as its proven floor. The hold is the version's
own `budget.maxUsd`, which bounds it in flight; without one it is 0 until 20 versions
settled, then 1.5 times the p99 of their spend.

##### deadlineMs

> `readonly` **deadlineMs**: `number`

The chain's wall clock, from its first version's start. A running version is aborted at it.

##### minImprovement?

> `readonly` `optional` **minImprovement?**: `number`

A version takes the lead when its score beats the kept version's by more than this.
 Default 0.

##### identicalFailures?

> `readonly` `optional` **identicalFailures?**: `number`

Stop after this many versions in a row failed identically: each run ended `driver-failed`
with the same error, or the judge could not score it. Such a failure repeats whatever the
next change is (a refused workspace file, a broken credential), so neither patience nor a
version cap should be what stops it. Default 3.

***

### VersionJudge

An outside judge. Runtime calls it after a version's settle record exists, never inside the
 version's tree, and gives it no handle into that tree. Place it where you like, such as its own
 sandbox through `runIsolatedCheck({ box })`.

#### Properties

##### digest

> `readonly` **digest**: `` `sha256:${string}` ``

The sha256 of the judge's code and configuration. Every verdict must carry it, and a chain
 whose ledger was opened under another digest is refused.

#### Methods

##### judge()

> **judge**(`version`, `signal`): `Promise`\<[`VersionVerdict`](#versionverdict)\>

###### Parameters

###### version

[`SettledPursuitVersion`](#settledpursuitversion)

###### signal

`AbortSignal`

###### Returns

`Promise`\<[`VersionVerdict`](#versionverdict)\>

***

### VersionVerdict

#### Properties

##### score

> `readonly` **score**: `number` \| `null`

Higher is better. `null` when the judge could not score the version: the cell is recorded
 unscored, and an unscored version never takes the lead.

##### judgeDigest

> `readonly` **judgeDigest**: `` `sha256:${string}` ``

Must equal `VersionJudge.digest`.

##### detail?

> `readonly` `optional` **detail?**: `unknown`

What the judge measured, retained verbatim in the ledger. JSON values only.

##### check?

> `readonly` `optional` **check?**: [`CheckVerdict`](runtime.md#checkverdict)

The check's per-item verdict, when the judge is a check: what `'review-of-best'` mounts and
 what the next version's bar compares against.

***

### SettledPursuitVersion

A settled version, as the judge and `next` read it.

#### Extended by

- [`JudgedPursuitVersion`](#judgedpursuitversion)

#### Properties

##### version

> `readonly` **version**: `number`

1 for the first version: the node's registration ordinal plus 1.

##### nodeId

> `readonly` **nodeId**: `string`

The version's node in the chain's search ledger.

##### runId

> `readonly` **runId**: `string`

##### runDir

> `readonly` **runDir**: `string`

##### settleDigest

> `readonly` **settleDigest**: `` `sha256:${string}` ``

The sha256 of the version's `result.json` bytes: its seal.

##### result

> `readonly` **result**: [`SupervisedResult`](runtime.md#supervisedresult)\<`unknown`\>

##### profile

> `readonly` **profile**: `AgentProfile`

The profile the version executed: the first version's, or its parent's plus its change.

##### parent?

> `readonly` `optional` **parent?**: `object`

The version it forked from. Absent for the first version.

###### version

> `readonly` **version**: `number`

###### runId

> `readonly` **runId**: `string`

###### settleDigest

> `readonly` **settleDigest**: `` `sha256:${string}` ``

##### change?

> `readonly` `optional` **change?**: `AgentProfileDiff`

***

### JudgedPursuitVersion

A settled version, as the judge and `next` read it.

#### Extends

- [`SettledPursuitVersion`](#settledpursuitversion)

#### Properties

##### version

> `readonly` **version**: `number`

1 for the first version: the node's registration ordinal plus 1.

###### Inherited from

[`SettledPursuitVersion`](#settledpursuitversion).[`version`](#version)

##### nodeId

> `readonly` **nodeId**: `string`

The version's node in the chain's search ledger.

###### Inherited from

[`SettledPursuitVersion`](#settledpursuitversion).[`nodeId`](#nodeid)

##### runId

> `readonly` **runId**: `string`

###### Inherited from

[`SettledPursuitVersion`](#settledpursuitversion).[`runId`](#runid-2)

##### runDir

> `readonly` **runDir**: `string`

###### Inherited from

[`SettledPursuitVersion`](#settledpursuitversion).[`runDir`](#rundir)

##### settleDigest

> `readonly` **settleDigest**: `` `sha256:${string}` ``

The sha256 of the version's `result.json` bytes: its seal.

###### Inherited from

[`SettledPursuitVersion`](#settledpursuitversion).[`settleDigest`](#settledigest)

##### result

> `readonly` **result**: [`SupervisedResult`](runtime.md#supervisedresult)\<`unknown`\>

###### Inherited from

[`SettledPursuitVersion`](#settledpursuitversion).[`result`](#result-3)

##### profile

> `readonly` **profile**: `AgentProfile`

The profile the version executed: the first version's, or its parent's plus its change.

###### Inherited from

[`SettledPursuitVersion`](#settledpursuitversion).[`profile`](#profile)

##### parent?

> `readonly` `optional` **parent?**: `object`

The version it forked from. Absent for the first version.

###### version

> `readonly` **version**: `number`

###### runId

> `readonly` **runId**: `string`

###### settleDigest

> `readonly` **settleDigest**: `` `sha256:${string}` ``

###### Inherited from

[`SettledPursuitVersion`](#settledpursuitversion).[`parent`](#parent)

##### change?

> `readonly` `optional` **change?**: `AgentProfileDiff`

###### Inherited from

[`SettledPursuitVersion`](#settledpursuitversion).[`change`](#change)

##### verdict

> `readonly` **verdict**: [`VersionVerdict`](#versionverdict)

***

### NextPursuitVersionInput

#### Properties

##### best

> `readonly` **best**: [`JudgedPursuitVersion`](#judgedpursuitversion)

The version the next one forks from: the version the chain keeps.

##### last

> `readonly` **last**: [`JudgedPursuitVersion`](#judgedpursuitversion)

The most recently judged version.

##### versions

> `readonly` **versions**: readonly [`JudgedPursuitVersion`](#judgedpursuitversion)[]

Every judged version, first first.

***

### PursuitVersionChain

The chain as its search ledger records it, returned beside the kept version's result.

#### Properties

##### ledgerPath

> `readonly` **ledgerPath**: `string`

`<runDir>.search/ledger.jsonl`: the chain's only record and checkpoint.

##### searchId

> `readonly` **searchId**: `string`

##### reason

> `readonly` **reason**: `SearchCloseReason`

Why the chain stopped: the kernel's close reason (`patience`, `max-nodes`, `budget`,
 `deadline` or `converged`).

##### identicalFailures?

> `readonly` `optional` **identicalFailures?**: `object`

Present when the chain stopped because its last `versions` versions failed identically
 (`stop.identicalFailures`); `reason` is then `converged`.

###### versions

> `readonly` **versions**: `number`

###### failure

> `readonly` **failure**: `string`

##### best

> `readonly` **best**: `number`

The kept version's number: the kernel's leader when the chain closed.

##### versions

> `readonly` **versions**: readonly [`JudgedPursuitVersion`](#judgedpursuitversion)[]

Every judged version, first first.

##### spend

> `readonly` **spend**: `object`

Known dollars, proven floors of unknown ones, and the counts of each.

##### receipt

> `readonly` **receipt**: `SearchHistoryReceipt`

A bounded receipt over the exact ledger bytes.

***

### EnvironmentTarget

One environment named by the provider that issued it.

#### Extended by

- [`ReconciledEnvironment`](#reconciledenvironment)

#### Properties

##### provider

> `readonly` **provider**: `string`

##### environmentId

> `readonly` **environmentId**: `string`

***

### UnconfirmedEnvironmentPort

The caller's provider adapter. `read` and `delete` take the provider's own id.
A delete that finds the environment already gone reports `absent`, and one after which an agent
may still be running reports `unknown`.

#### Methods

##### read()

> **read**(`target`): `Promise`\<[`EnvironmentPresence`](#environmentpresence)\>

###### Parameters

###### target

[`EnvironmentTarget`](#environmenttarget)

###### Returns

`Promise`\<[`EnvironmentPresence`](#environmentpresence)\>

##### delete()

> **delete**(`target`): `Promise`\<[`EnvironmentDeletion`](#environmentdeletion)\>

###### Parameters

###### target

[`EnvironmentTarget`](#environmenttarget)

###### Returns

`Promise`\<[`EnvironmentDeletion`](#environmentdeletion)\>

***

### ReconciledEnvironment

An environment this call proved gone. `nodeId` is the teardown record that named it.

#### Extends

- [`EnvironmentTarget`](#environmenttarget)

#### Properties

##### provider

> `readonly` **provider**: `string`

###### Inherited from

[`EnvironmentTarget`](#environmenttarget).[`provider`](#provider)

##### environmentId

> `readonly` **environmentId**: `string`

###### Inherited from

[`EnvironmentTarget`](#environmenttarget).[`environmentId`](#environmentid)

##### nodeId?

> `readonly` `optional` **nodeId?**: `string`

***

### UnreconciledEnvironment

An environment, or a node with no id, this call could not decide.

#### Properties

##### nodeId?

> `readonly` `optional` **nodeId?**: `string`

##### provider?

> `readonly` `optional` **provider?**: `string`

##### environmentId?

> `readonly` `optional` **environmentId?**: `string`

##### detail

> `readonly` **detail**: `string`

***

### UnconfirmedTeardownReconcile

The three sets one reconcile call returns. A repeated id is acted on once and reported
 on every node that names it.

#### Properties

##### confirmed

> `readonly` **confirmed**: readonly [`ReconciledEnvironment`](#reconciledenvironment)[]

##### deleted

> `readonly` **deleted**: readonly [`ReconciledEnvironment`](#reconciledenvironment)[]

##### unknown

> `readonly` **unknown**: readonly [`UnreconciledEnvironment`](#unreconciledenvironment)[]

***

### RunCancelWithdrawal

Who withdrew a run cancel, why, and the request as it was written.

#### Properties

##### operator

> `readonly` **operator**: `string`

##### reason

> `readonly` **reason**: `string`

##### at

> `readonly` **at**: `string`

ISO timestamp of the withdrawal.

##### request

> `readonly` **request**: [`RunCancelRequest`](runtime.md#runcancelrequest)

***

### RunEvidenceBounds

Caps in characters, except `toolCalls`; `totalChars` is measured on `JSON.stringify`.

#### Properties

##### settledChars?

> `readonly` `optional` **settledChars?**: `number`

##### toolCalls?

> `readonly` `optional` **toolCalls?**: `number`

##### toolCallChars?

> `readonly` `optional` **toolCallChars?**: `number`

##### messageChars?

> `readonly` `optional` **messageChars?**: `number`

##### totalChars?

> `readonly` `optional` **totalChars?**: `number`

***

### PursuitFork

Start a run as a version of a settled run: the parent's recorded root inputs plus one change.

The call's `profile`, `task` and `budget` must be the parent's, byte for byte, as its sealed
journal records them. Runtime applies `change` to that profile and runs the result in a new
run directory. The parent directory is read and never written.

#### Properties

##### runDir

> `readonly` **runDir**: `string`

The settled parent's run directory.

##### settleDigest

> `readonly` **settleDigest**: `` `sha256:${string}` ``

The sha256 of the parent's `result.json` bytes: the sealed point the fork starts from.

##### change

> `readonly` **change**: `AgentProfileDiff`

The one change, applied to the parent's root profile. Its `id` is recorded.

##### acceptUncertain?

> `readonly` `optional` **acceptUncertain?**: `boolean`

Fork a parent whose journal holds a node without a terminal record, an unbegun owned tree, an
unconfirmed teardown, or work in flight. Such a node may still act, and a fork never replays
the parent's children, so it can only duplicate work outside the fork's tree. The root then
records those node ids as `forkParentUncertainNodes`. Omit it to refuse such a parent.

***

### RunDirectoryLockHolder

What the lock file records about its holder.

#### Extended by

- [`RunDirectoryLock`](#rundirectorylock)

#### Properties

##### pid

> `readonly` **pid**: `number`

##### generation?

> `readonly` `optional` **generation?**: `number`

Monotonic acquisition generation; absent on legacy lock records.

##### startedAt

> `readonly` **startedAt**: `string`

ISO instant the holder took the lock.

##### runId

> `readonly` **runId**: `string`

##### processStart?

> `readonly` `optional` **processStart?**: `string`

The OS's start token for `pid` when the host reports one. A holder without one is never proved dead.

##### host?

> `readonly` `optional` **host?**: `string`

Hostname of the holder. Records written before it existed are never proved dead.

##### bootId?

> `readonly` `optional` **bootId?**: `string`

##### pidNamespace?

> `readonly` `optional` **pidNamespace?**: `string`

##### lock?

> `readonly` `optional` **lock?**: `LockIdentity`

Inode identity of the lock file this record was written into.

***

### RunDirectoryLock

A held lock. `release()` removes the file; it is safe to call more than once.

#### Extends

- [`RunDirectoryLockHolder`](#rundirectorylockholder)

#### Properties

##### pid

> `readonly` **pid**: `number`

###### Inherited from

[`RunDirectoryLockHolder`](#rundirectorylockholder).[`pid`](#pid)

##### startedAt

> `readonly` **startedAt**: `string`

ISO instant the holder took the lock.

###### Inherited from

[`RunDirectoryLockHolder`](#rundirectorylockholder).[`startedAt`](#startedat-2)

##### runId

> `readonly` **runId**: `string`

###### Inherited from

[`RunDirectoryLockHolder`](#rundirectorylockholder).[`runId`](#runid-4)

##### processStart?

> `readonly` `optional` **processStart?**: `string`

The OS's start token for `pid` when the host reports one. A holder without one is never proved dead.

###### Inherited from

[`RunDirectoryLockHolder`](#rundirectorylockholder).[`processStart`](#processstart)

##### host?

> `readonly` `optional` **host?**: `string`

Hostname of the holder. Records written before it existed are never proved dead.

###### Inherited from

[`RunDirectoryLockHolder`](#rundirectorylockholder).[`host`](#host)

##### bootId?

> `readonly` `optional` **bootId?**: `string`

###### Inherited from

[`RunDirectoryLockHolder`](#rundirectorylockholder).[`bootId`](#bootid)

##### pidNamespace?

> `readonly` `optional` **pidNamespace?**: `string`

###### Inherited from

[`RunDirectoryLockHolder`](#rundirectorylockholder).[`pidNamespace`](#pidnamespace)

##### lock?

> `readonly` `optional` **lock?**: `LockIdentity`

Inode identity of the lock file this record was written into.

###### Inherited from

[`RunDirectoryLockHolder`](#rundirectorylockholder).[`lock`](#lock)

##### generation

> `readonly` **generation**: `number`

Monotonic acquisition generation; absent on legacy lock records.

###### Overrides

[`RunDirectoryLockHolder`](#rundirectorylockholder).[`generation`](#generation)

##### path

> `readonly` **path**: `string`

#### Methods

##### run()

> **run**\<`T`\>(`operation`): `T`

Bind durable writes to this acquisition, including work queued before release.

###### Type Parameters

###### T

`T`

###### Parameters

###### operation

() => `T`

###### Returns

`T`

##### release()

> **release**(): `Promise`\<`void`\>

###### Returns

`Promise`\<`void`\>

***

### RunDirectoryHolderLiveness

What [runDirectoryHolderIsLive](#rundirectoryholderislive) proved about a run directory's recorded holder.

#### Properties

##### live

> `readonly` **live**: `boolean`

False only when the holder that took the lock is proved dead; a holder that cannot be proved dead reads as live.

##### unknown?

> `readonly` `optional` **unknown?**: `true`

The holder could not be verified on this host. `live` stays conservative for exclusion.

##### holder?

> `readonly` `optional` **holder?**: [`RunDirectoryLockHolder`](#rundirectorylockholder)

The holder the lock file names. Absent when no lock file names one, which reads as not live.

***

### RunReopen

`supervisePursuit`'s `reopen` option: reopen this settled run under its own run id, or give an
 unsettled one more time.

#### Properties

##### operator

> `readonly` **operator**: `string`

Who reopens the run. Required and non-empty.

##### reason

> `readonly` **reason**: `string`

Why. Required and non-empty.

##### operationId

> `readonly` **operationId**: `string`

Idempotency key: calling again with it finishes a reopen that crashed partway.

##### budget?

> `readonly` `optional` **budget?**: [`Budget`](runtime.md#budget-11)

The budget the reopened run is held to, recorded on its `reopened` row, which a later resume
must then match. Omit and the call's `budget` must equal the recorded one: the root's, or the
last budget a reopen recorded. A run that settled `budget-exhausted` and reopens without a
larger budget pauses at once (with `driverRetry.pauseRootStops`) or settles
`budget-exhausted` again. A deadline is measured from the original root instant, so a run
whose recorded deadline has passed settles `deadline` at once unless this budget drops the
deadline or moves it. On a run that has not settled it may do only that: any other change is
refused, and so is a reopen without it.

***

### RunState

Runtime evidence only. Product-specific launch, checks and trace completeness belong to callers.

#### Properties

##### runId?

> `readonly` `optional` **runId?**: `string`

The run that `phase` and `holderLive` describe: the directory's latest.

##### phase?

> `readonly` `optional` **phase?**: `"running"` \| `"down"` \| `"settled"` \| `"parked"` \| `"cancelling"`

Absent when a recorded holder cannot be verified on this host.

##### failureCode?

> `readonly` `optional` **failureCode?**: `"unknown"` \| `"aborted"` \| `"budget-exhausted"` \| `"provider-contract"` \| `"request-rejected"` \| `"transport"` \| `"nested-recovery"` \| `"deadline-exceeded"` \| `"credential-refused"` \| `"upstream-unavailable"` \| `"retained-unobservable"` \| `"platform"` \| `"work-failed"`

A persisted typed root failure; legacy failure messages do not establish a code.

##### settle?

> `readonly` `optional` **settle?**: [`SupervisedResult`](runtime.md#supervisedresult)\<`unknown`\>

##### cancelRequest?

> `readonly` `optional` **cancelRequest?**: [`RunCancelRequest`](runtime.md#runcancelrequest)

##### awaitingGates?

> `readonly` `optional` **awaitingGates?**: readonly [`AskedGate`](runtime.md#askedgate)[]

Every gate visit asked in this directory that is still open, each with the run that asked it:
 what needs a person. One with another `runId` than this state's belongs to another run: its
 answer is accepted, and followed only by a process that holds or resumes that run.

##### holderLive?

> `readonly` `optional` **holderLive?**: `boolean`

Absent when holder liveness is unknown. This is advisory, never ownership authorization.

##### lastActivityAt?

> `readonly` `optional` **lastActivityAt?**: `string`

Latest explicit Runtime timestamp observed, as ISO UTC; never a filesystem mtime.

***

### DurableFailureRecord

What `failure.json` records about the most recent throw.

#### Properties

##### runId

> `readonly` **runId**: `string`

##### pursuitId

> `readonly` **pursuitId**: `string`

##### at

> `readonly` **at**: `string`

ISO instant the throw was recorded.

##### error

> `readonly` **error**: `object`

###### name

> `readonly` **name**: `string`

###### message

> `readonly` **message**: `string`

###### providerTraceId?

> `readonly` `optional` **providerTraceId?**: `string`

###### stack?

> `readonly` `optional` **stack?**: `string`

Where the innermost cause was thrown. A failed store operation is wrapped before it ends
 the run, so the outer error's own frames name only the wrapper.

##### rootStream?

> `readonly` `optional` **rootStream?**: [`RootStreamReceipt`](runtime.md#rootstreamreceipt)

The root's retained provider stream at the time of the throw, when the directory holds one:
 a root that died mid-turn keeps what it had streamed, and this names it.

***

### SpawnJournalCursor

Serializable checkpoint of a committed byte boundary, bound to one file and its bytes.

#### Properties

##### file

> `readonly` **file**: `string`

##### offset

> `readonly` **offset**: `number`

##### boundary

> `readonly` **boundary**: `string`

***

### SpawnJournalReadOptions

#### Properties

##### invalid?

> `readonly` `optional` **invalid?**: `"throw"` \| `"skip"`

Read-only projections may skip malformed physical rows; execution readers stay strict.

##### after?

> `readonly` `optional` **after?**: [`SpawnJournalCursor`](#spawnjournalcursor)

##### tailBytes?

> `readonly` `optional` **tailBytes?**: `number`

Initial opening-and-tail window, or an incremental page's byte budget. A crossing record
is read whole, so one large record can exceed this budget. Omit for complete history.

***

### SpawnJournalReadResult

#### Properties

##### records

> `readonly` **records**: readonly [`SpawnJournalReadRecord`](#spawnjournalreadrecord)[]

##### cursor?

> `readonly` `optional` **cursor?**: [`SpawnJournalCursor`](#spawnjournalcursor)

Absent only when the journal does not exist. Treat as opaque and persist unchanged.

##### reset

> `readonly` **reset**: `boolean`

The supplied cursor no longer matches; this page starts over.

##### truncated

> `readonly` **truncated**: `boolean`

An initial opening-and-tail window omitted records between its two windows.

##### remainingBytes

> `readonly` **remainingBytes**: `number`

Bytes after the committed cursor in this snapshot, including an incomplete final write.

***

### SupervisePursuitOptions

#### Extends

- [`SuperviseOptions`](runtime.md#superviseoptions)

#### Properties

##### pursuitId

> `readonly` **pursuitId**: `string`

Stable objective identity spanning concrete Runtime runs.

##### runDir

> `readonly` **runDir**: `string`

One concrete Runtime execution owns one durable directory and observer journal.
A pursuit spanning several runs reuses `pursuitId` across distinct `runDir`s;
Intelligence joins those isolated projections without a shared write head.

###### Overrides

[`SuperviseOptions`](runtime.md#superviseoptions).[`runDir`](runtime.md#rundir-2)

##### retainedAtSettlement?

> `readonly` `optional` **retainedAtSettlement?**: `"release"`

Always `'release'`: settlement seals the segment, so retained environments are released.
`'keep'` is refused: a reopen continues the root owner alone. Pass `retainRestorePoint` to keep
the root owner's restore point and latest environment for a reopen; pass it only when something
ends what it keeps (Discovery's retire step does).

###### Overrides

[`SuperviseOptions`](runtime.md#superviseoptions).[`retainedAtSettlement`](runtime.md#retainedatsettlement-2)

##### fork?

> `readonly` `optional` **fork?**: [`PursuitFork`](#pursuitfork)

Run this pursuit as a version of a settled run: `profile`, `task` and `budget` must equal the
parent's recorded root, and Runtime executes the parent's profile with `fork.change` applied.
The root's `execution.correlation` records the parent, its sealed digest, the change and the
lineage (`RUN_FORK_CORRELATION_KEYS`). The fork's `runDir` must lie outside the parent's, and
the parent's outside it. The parent's directory is never written, and a refused fork, such as
one whose parent has an uncertain node, writes nothing.

##### versions?

> `readonly` `optional` **versions?**: [`PursuitVersions`](#pursuitversions)

Continue this pursuit across versions, on Eval's search kernel. The first version runs at
`runDir` as usual, or is read back when that directory already settled. After each version
settles, `versions.judge` scores it from outside its tree; unless `versions.stop` ends the
chain, the next version forks from the version the chain keeps with the change
`versions.next` returns, at `<runDir>.v<n>` with run id `<runId>.v<n>`. The search ledger at
`<runDir>.search/ledger.jsonl` records every version as a node, every change as an edge, and
every run and verdict as a cell; it is the chain's only record and checkpoint. A call on a
closed chain reads it back; a call on an open chain continues it without re-running or
re-judging a settled version. Aborting `signal` pauses the chain: the call rejects and a later
call continues it. The call returns the kept version's result with the chain.

##### observerDelivery?

> `readonly` `optional` **observerDelivery?**: [`PursuitObserverDelivery`](#pursuitobserverdelivery)

Deliver this run's observer projection to Intelligence at start, every `intervalMs` while it
runs, and at settlement or failure, so the run is findable by its pursuit id from wherever it
was started. Optional and fail-open: a delivery that fails is reported once and never changes
the run. Each version of a `versions` chain delivers its own run under the same pursuit.

##### reopen?

> `readonly` `optional` **reopen?**: [`RunReopen`](#runreopen)

Reopen this settled run under its own run id instead of refusing it (`./run-reopen.ts`).
Under the directory lock, `result.json` is archived byte for byte to `settles/<n>.json`, one
`reopened` journal row names the operator and reason, the run's settled cancel operation is
moved aside, and the run resumes from its journal (`resume: true`): settled children replay by
key and spend from before the reopen is debited once. `reopen.budget`, when set, replaces the
call's `budget` and is recorded for later resumes. On a run that has not settled,
`reopen.budget` may only lift or extend the recorded deadline, and a stop already requested is
still applied; without it there is "nothing to reopen; resume it". Refused with `fork` or
`versions`. A reopen whose budget or reservation policy the recorded run refuses ("resume
budget mismatch") writes nothing.

##### pendingCancellationId?

> `readonly` `optional` **pendingCancellationId?**: `string`

Recover this pending file-backed cancellation under the run directory lock. A missing,
different or terminal operation refuses entry before the observer or execution starts.

##### runContext?

> `readonly` `optional` **runContext?**: [`InMemoryRunContext`](runtime.md#inmemoryruncontext)

Whole-run persistence and ownership. SQL contexts are acquired before replay and compute.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`runContext`](runtime.md#runcontext-2)

##### budget

> `readonly` **budget**: [`Budget`](runtime.md#budget-11)

The conserved compute pool for the whole run.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`budget`](runtime.md#budget-21)

##### rootHandle?

> `readonly` `optional` **rootHandle?**: [`RootHandle`](runtime.md#roothandle)\<`unknown`\>

Caller-created live handle for observing, steering, or cancelling this root manager. Runtime
attaches it before execution and detaches it after the join barrier.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`rootHandle`](runtime.md#roothandle-2)

##### signal?

> `readonly` `optional` **signal?**: `AbortSignal`

Caller-owned cancellation for the complete recursive run. Aborting it cascades through the
root scope and every live child, including acquisition and backend execution.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`signal`](runtime.md#signal-38)

##### execution?

> `readonly` `optional` **execution?**: [`AgentExecutionRef`](runtime.md#agentexecutionref)

Trusted candidate and pursuit attribution for the root. The runtime derives profile/task
digests itself from the exact detached values it executes.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`execution`](runtime.md#execution-5)

##### backend?

> `readonly` `optional` **backend?**: [`ExecutorConfig`](runtime.md#executorconfig)

WHERE workers run — derives the worker seam. Provide this OR an explicit `makeWorkerAgent`.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`backend`](runtime.md#backend-5)

##### selectSeat?

> `readonly` `optional` **selectSeat?**: [`SelectSeat`](#selectseat-2)

Resolve an authored subscription stage to one eligible seat and a backend pinned to its
credential reference. The callback may report stage exhaustion with `resumeAt`; Runtime
advances the authored chain and never writes credentials into its record.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`selectSeat`](runtime.md#selectseat-1)

##### useProfilePrimarySeat?

> `readonly` `optional` **useProfilePrimarySeat?**: [`UseProfilePrimarySeat`](#useprofileprimaryseat-2)

Use the profile's exact harness and model as a single stage of `selectSeat` when the
profile has no authored seat chain. The host supplies the same policy on resume.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`useProfilePrimarySeat`](runtime.md#useprofileprimaryseat-1)

##### deliverable?

> `readonly` `optional` **deliverable?**: `string` \| [`DeliverableSpec`](runtime.md#deliverablespec)\<`unknown`\>

The independent completion check for backend-derived workers and direct supervisor
 submissions. Strongly recommended: without it the supervisor cannot submit its own work and
 backend-derived workers fall back to their own validity signal. A `string` names an entry in
 `registry.deliverables`.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`deliverable`](runtime.md#deliverable-5)

##### resolveDeliverable?

> `readonly` `optional` **resolveDeliverable?**: (`input`) => [`DeliverableSpec`](runtime.md#deliverablespec)\<`unknown`\> \| `null` \| `undefined`

Resolve the completion check for one exact authorized backend-derived child. The callback runs
after spawn authorization and receives a detached immutable context. It may return `undefined`
to use the run-wide `deliverable`, or `null` to omit this child's assignment check and continuation.
Null does not turn completion into acceptance or erase existing backend/descendant verdicts.
An unchecked child must declare compatible tools: disable inherited spawn rights and author its
coordination grants without `submit_result` or `read_continuation`. Explicit incompatible
grants remain refused; the authorized profile is never rewritten after this callback.

###### Parameters

###### input

[`AuthorizedSpawnContext`](#authorizedspawncontext)

###### Returns

[`DeliverableSpec`](runtime.md#deliverablespec)\<`unknown`\> \| `null` \| `undefined`

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`resolveDeliverable`](runtime.md#resolvedeliverable-1)

##### registry?

> `readonly` `optional` **registry?**: [`SuperviseRegistry`](runtime.md#superviseregistry)

Name→value tables for the four code-valued options, so a recorded run configuration can name
 them instead of carrying closures. See [SuperviseRegistry](runtime.md#superviseregistry).

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`registry`](runtime.md#registry-5)

##### coordination?

> `readonly` `optional` **coordination?**: [`CoordinationTransportOptions`](#coordinationtransportoptions)

Where the coordination MCP binds when the supervisor is harness-driven. Omit = an ephemeral
 port on `127.0.0.1`, which an off-host root cannot reach. A non-loopback host is refused
 unless authentication is configured; provider managers also need a reachable public URL.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`coordination`](runtime.md#coordination-1)

##### peerMail?

> `readonly` `optional` **peerMail?**: `boolean` \| \{ `limits?`: `Partial`\<[`PeerMailLimits`](runtime.md#peermaillimits)\>; \}

OPT-IN peer mail for the run's workers: sibling-to-sibling `send_mail` / `read_mail`, bounded
 and audited (`CoordinationToolsOptions.peerMail`). The runtime mints one capability URL per
 spawn, serves the mail listener beside the coordination MCP, and hands each worker its
 endpoint on [runtime.WorkerSpawnContext.peerMailUrl](runtime.md#peermailurl).

 On the backend-derived worker path the runtime also MOUNTS that endpoint, the way a driver
 receives its coordination MCP: out of band on the bridge's `runtime_attachments`, so the
 authored profile digest never moves, and inside the leaf factory, so `authorizeSpawn` has
 already decided the profile. A `bridge` worker therefore calls `send_mail` / `read_mail` as
 native tools. `provider` workers mount it through their runtime MCP attachment capability. `router` and `router-tools` workers run no MCP client, so the URL
 stays the caller's to use; every other backend refuses the spawn rather than mint a
 capability it can never reach. A caller-owned `makeWorkerAgent` owns its own mount.

 Requires a harness-brained supervisor; a router-brained supervisor is refused rather than
 silently unmailed.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`peerMail`](runtime.md#peermail-2)

##### peerAudit?

> `readonly` `optional` **peerAudit?**: `boolean`

Let sibling root managers read each other's recorded evidence. No mutation or steering. Default false.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`peerAudit`](runtime.md#peeraudit-1)

##### traceTools?

> `readonly` `optional` **traceTools?**: `boolean`

False removes observe_agent/read_journal from the root and every authored descendant. Default true.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`traceTools`](runtime.md#tracetools-1)

##### makeWorkerAgent?

> `readonly` `optional` **makeWorkerAgent?**: [`MakeWorkerAgent`](runtime.md#makeworkeragent)

Override the worker seam directly (tests / advanced) instead of deriving it from `backend`.
 This is caller-owned execution: profile security, spawn authorization, and recursive-driver
 selection below apply only to the backend-derived worker path. `authorizeMessage` still
 governs continuations sent through Runtime's coordination tools.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`makeWorkerAgent`](runtime.md#makeworkeragent-1)

##### makeLeafAgent?

> `readonly` `optional` **makeLeafAgent?**: [`MakeWorkerAgent`](runtime.md#makeworkeragent)

Override ONLY how an authorized LEAF executes, keeping the whole backend-derived path —
 profile security, spawn authorization, recursive-driver selection, nested supervisors — in
 force. Unlike `makeWorkerAgent`, which replaces that path, this slots inside it: the kernel
 authorizes and classifies every spawn, and a child that is NOT a driver runs through this
 factory instead of `backend`. A child that IS a driver still becomes a nested supervisor, whose
 own leaves use this same factory. Composes with `authorizeSpawn`; `backend` is then optional.
 This is the seam an offline test or a pinning layer (an agent graph) should use.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`makeLeafAgent`](runtime.md#makeleafagent-1)

##### recoverExecutor?

> `readonly` `optional` **recoverExecutor?**: [`ExecutorFactory`](runtime.md#executorfactory-1)\<`unknown`\>

Reconstruct executors for interrupted children on resume, for a run that owns its worker
 factory (`makeWorkerAgent`/`makeLeafAgent`). Backend-derived recursive managers register one
 automatically; a caller-owned factory cannot be, so a leaf whose execution can RE-ATTACH
 across a process boundary (a sandbox session, a CLI bridge session — an executor that
 journals its admission through the retained seam) needs this for a resume to recover the
 in-flight child instead of refusing its key `in-doubt`. The factory receives the
 reconstructed spec and the child's journaled context, including its prior admissions.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`recoverExecutor`](runtime.md#recoverexecutor-2)

##### driverBackend?

> `readonly` `optional` **driverBackend?**: [`ExecutorConfig`](runtime.md#executorconfig)

Run harness-brained supervisors here. Automatic execution supports a local `bridge`, or a
provider advertising runtime MCP attachments with authenticated `coordination.publicUrl`.
 Defaults to `backend`; separate it when managers and workers use different services.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`driverBackend`](runtime.md#driverbackend-1)

##### profileSecurity?

> `readonly` `optional` **profileSecurity?**: `AgentProfileSecurityPolicy`

Security policy applied to every manager-authored child profile before budget reservation.
 The default blocks local and remote MCP, hooks, and connection grants. Pass an explicit
 allowlist to grant remote MCP hosts or other author-controlled capabilities.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`profileSecurity`](runtime.md#profilesecurity-1)

##### authorizeSpawn?

> `readonly` `optional` **authorizeSpawn?**: (`input`) => [`AuthorizedSpawn`](#authorizedspawn)

Product authority over one complete manager-authored spawn. The callback sees the detached,
 immutable profile, task, budget, label, and key together, so approving a profile cannot
 authorize a different task. Return the exact allowed profile (which may be narrowed) plus
 trusted candidate/pursuit attribution, or throw to refuse the whole spawn before reservation.

###### Parameters

###### input

###### profile

`AgentProfile`

###### parent

`AgentProfile`

###### parentIdentity

[`NodeExecutionIdentity`](runtime.md#nodeexecutionidentity)

Trusted identity of the manager authorizing this exact child.

###### parentNodeId

`string`

Concrete manager node; never accepted from model-authored tool arguments.

###### assignmentId

`string`

Stable manager-scoped assignment, including deterministic unkeyed siblings.

###### task

`unknown`

###### budget

[`Budget`](runtime.md#budget-11)

###### label

`string`

###### key?

`string`

###### depth

`number`

###### analyst?

`string`

Present (as the analyst id) only when the runtime's analyst-on-settle hook initiated this
 spawn — authored by the runtime, never accepted from a driver's tool arguments. A node-pinning
 authority reads it to admit the analyst node it would refuse as a driver-authored spawn.

###### map?

[`MapSpawnMarker`](runtime.md#mapspawnmarker)

Present only when a map route started this spawn — authored by the runtime, never accepted
 from tool arguments. A node-pinning authority reads it to admit the map's item or join.

###### route?

[`RouteSpawnMarker`](https://github.com/tangle-network/agent-runtime/blob/main/src/mcp/tools/coordination-route-contracts.ts)

Present only when a flow's entry or routes edge started this spawn — authored by the
 runtime, never accepted from tool arguments. A node-pinning authority reads it to admit the
 node the edge names.

###### continuity?

[`ContinuityMode`](#continuitymode)

The EFFECTIVE continuity of this spawn, resolved by the coordination layer.

###### Returns

[`AuthorizedSpawn`](#authorizedspawn)

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`authorizeSpawn`](runtime.md#authorizespawn-1)

##### authorizeMessage?

> `readonly` `optional` **authorizeMessage?**: (`input`) => [`AuthorizedDownMessage`](#authorizeddownmessage)

Product authority over every continuation sent to a live child. When spawn authorization is
enabled, omitting this refuses steer/answer instructions instead of silently extending the
authorized task. The exact worker identity and detached bytes are recorded before delivery.

###### Parameters

###### input

[`DownMessageAuthorizationInput`](#downmessageauthorizationinput) & `object`

###### Returns

[`AuthorizedDownMessage`](#authorizeddownmessage)

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`authorizeMessage`](runtime.md#authorizemessage-1)

##### router?

> `readonly` `optional` **router?**: [`RouterTransportConfig`](runtime.md#routertransportconfig)

The supervisor's router substrate (`profile.harness` omitted or `cli-base`). The profile's
 model wins.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`router`](runtime.md#router-4)

##### rootDriverFromBackend?

> `readonly` `optional` **rootDriverFromBackend?**: `boolean`

When `driverBackend` is absent, whether an external-harness ROOT may default to running on
 `backend` (where workers run). `true` (default) keeps the convenience every direct caller has.
 Rooted `runGraph` calls set `false`, so an external root needs an explicit `driverBackend`.
 Flow graphs keep derivation for native child drivers; their root uses Runtime's deterministic
 brain and makes no model call through this backend.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`rootDriverFromBackend`](runtime.md#rootdriverfrombackend)

##### resolveSpawnProfile?

> `readonly` `optional` **resolveSpawnProfile?**: (`profile`) => `AgentProfile`

Pre-journal profile resolution: the profile a driver authored → the profile that will run
 (`CoordinationToolsOptions.resolveSpawnProfile`), for the spawn itself and its pre-flight
 gate alike (#1281). A pinning layer sets this alongside `authorizeSpawn` so the backend
 gate and the authorization see the same canonical profile. Identity-free and synchronous;
 throw to refuse.

###### Parameters

###### profile

`AgentProfile`

###### Returns

`AgentProfile`

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`resolveSpawnProfile`](runtime.md#resolvespawnprofile)

##### profileGuidance?

> `readonly` `optional` **profileGuidance?**: `"profile-kb"`

OPT-IN standing guidance from the profile knowledge base
 (`@tangle-network/agent-interface/profile-kb`). `'profile-kb'` composes harness guidance,
 then model guidance, then the profile's own text into the root profile and into every
 profile a manager spawns, before identity is fixed, so receipts bind the prompt that ran.
 Omit to run profiles exactly as authored: Runtime selects no standing guidance by itself.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`profileGuidance`](runtime.md#profileguidance-1)

##### inheritSpawnRights?

> `readonly` `optional` **inheritSpawnRights?**: `boolean`

Whether a spawned profile that declares no Runtime coordination tool receives its manager's
 coordination grants (`spawn_worker`, `observe_agent`, and the rest, plus `submit_result` so it
 can still deliver work it does itself), so every child can lead children of its own. Default
 `true`. A child whose author wrote any coordination entry, true or false, keeps what was
 written (a `false` entry is dropped once it has kept the child a leaf). A child this run
 cannot drive as a manager (no driver for its harness, or no `router` for a harness-less one)
 stays a leaf, and so does every child of a run with no completion check (`deliverable` or
 `resolveDeliverable`), since a manager delivers its own work only through `submit_result`.
 `false` runs every authored profile exactly as written. Applies to backend-derived workers;
 a caller-owned `makeWorkerAgent` decides its own children.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`inheritSpawnRights`](runtime.md#inheritspawnrights)

##### graphRegistry?

> `readonly` `optional` **graphRegistry?**: `string`

The graph registry directory (`graph-registry`) whose stored graphs a manager's `run_graph`
 may start by `graphDigest`. Omit and `run_graph` takes graphs as data only.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`graphRegistry`](runtime.md#graphregistry-4)

##### promptRegistry?

> `readonly` `optional` **promptRegistry?**: [`PromptRegistry`](runtime.md#promptregistry)

The directive registry a graph subtask (a manager's `run_graph`, and a `maps` edge's `graph`
 item) resolves its edge directives against. `runGraph` passes its own `registry`, so a nested
 flow reads the directives of the graph that started it. Omit and subtasks resolve against the
 seeded kernel registry.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`promptRegistry`](runtime.md#promptregistry-1)

##### driveHarness?

> `readonly` `optional` **driveHarness?**: [`DriveHarness`](runtime.md#driveharness-2)

Run an external-harness supervisor explicitly. Required for a remote sandbox; optional as a
 caller-owned override for a local bridge.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`driveHarness`](runtime.md#driveharness-1)

##### driverRetry?

> `readonly` `optional` **driverRetry?**: [`DriverRetryPolicy`](runtime.md#driverretrypolicy)

How hard a transiently-failed EXTERNAL driver is re-entered before the run ends
`driver-failed`. A harness process SIGKILLed at a bridge timeout, a stream cut mid-turn, or an
upstream 5xx used to end a run of arbitrary length while its budget and deadline sat almost
untouched (#741). A retry re-enters the driver over the SAME scope, coordination server, and
live children; the bridge backend reattaches the harness session by its durable execution id.

Runtime's own refusals (a validation guard, an exhausted budget, an abort, a client-side
transport status) are never retried — they were decisions. Retries stop at the budget, the
deadline, an abort, or a run of attempts that changed nothing at all.

Omit = retry under the defaults. `{ enabled: false }` = the historical behavior where the first
driver failure ends the run. Applies to the root manager and every recursive manager under it.

`driverRetry.pauseRootStops: true` pauses recoverable ROOT stops: no progress, attempt ceilings,
repeated failure, unresolved pending work and spent budget. Each journals one `paused` row
(`replacesStop`, `streak`, `resumeAt`) and waits 5 minutes, doubling to 60. Terminal refusals,
completion, cancellation and declared deadlines still end the run. A root steer ends any pause;
a pool awaiting a refund can pause again. A token or resource deficit that even a full refund
cannot clear ends the drive. Nested managers keep their stops and settle `down` for their
parent. Refused with `driverRetry.enabled: false`. Default off.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`driverRetry`](runtime.md#driverretry-1)

##### onDriverAttempt?

> `readonly` `optional` **onDriverAttempt?**: (`record`) => `void` \| `Promise`\<`void`\>

Per-attempt record for every external driver in the tree — what makes "failed after N
 attempts, last cause X" visible instead of one backend's last words.

###### Parameters

###### record

[`DriverAttemptRecord`](runtime.md#driverattemptrecord)

###### Returns

`void` \| `Promise`\<`void`\>

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`onDriverAttempt`](runtime.md#ondriverattempt-1)

##### continuation?

> `readonly` `optional` **continuation?**: [`ContinuationPolicy`](runtime.md#continuationpolicy)

How an EXTERNAL-harness manager with a completion check is sent back when its turn ends with
the check unmet: `maxBarren`, an optional deadline, and the continuation note's profile and
switches.

A harness owns its own turn loop, so it decides when it is finished — and it can decide that
while the run has produced nothing. Measured on discovery-lab (n = 1,422 settled
runs): 376 of 376 winning runs ended on the driver's own completion, and the completion gate
could only LABEL an undelivered result `valid:false`, never send the driver back for it. By
2026-09-24, 650 recorded inputs had chosen seven different re-prompt counts, and the note the
director heard held no line of the check's verdict.

A continuation is the retry path, not a second loop: same scope, same coordination server,
same live children, and the same budget, deadline, and abort bounds. There is no count: the
loop ends when the check passes, on cancellation, on the budget, or at this deadline when one
is set; with none, no clock ends the run. After
`maxBarren` turns in a row without progress, each further continuation waits a barren pause
first, journaled `barren-pause`. A turn that ends, a blocked tool, and a lost
stream are segment boundaries, never the end of the run. Runtime writes the note from the check's verdict (`src/runtime/supervise/continuation.ts`); the
profile owns its words, and `append` may add a section but never replace one.

Required with `deliverable` (or `resolveDeliverable`) for an external manager, and applied to
every external manager with a completion check in the tree. Refused for a router-brained
manager, which runs its turn loop in process.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`continuation`](runtime.md#continuation-5)

##### childSettleGraceMs?

> `readonly` `optional` **childSettleGraceMs?**: `number` \| `null`

How long live children may keep running after the root driver returns or fails, before the join
barrier cascades the abort into them. `null` waits until children settle or the caller cancels.
An explicit run deadline always wins. Omit/`0` = immediate teardown.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`childSettleGraceMs`](runtime.md#childsettlegracems-2)

##### teardownConfirmMs?

> `readonly` `optional` **teardownConfirmMs?**: `number`

How long settlement keeps retrying a child teardown the executor has not confirmed, with
exponential backoff, before naming the child in `teardownUnconfirmed` with the provider
environment ids a sweeper deletes. The window opens with the first release, which counts
against it, and no destroy wait outlasts the later of the window and one release wait
(90 s). In a run that keeps its retained environments, each destroy had its release wait
before the window opens, so none outlasts the window. `0` makes one attempt only. Default:
90000 (90 seconds). See `SupervisorOpts.teardownConfirmMs`.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`teardownConfirmMs`](runtime.md#teardownconfirmms-4)

##### retainedResume?

> `readonly` `optional` **retainedResume?**: [`RetainedResumeSettings`](runtime.md#retainedresumesettings)

How a released box's confirmation waits on a host that answers 503 with Retry-After. See
 `SupervisorOpts.retainedResume`. Default: honour every Retry-After (at least 1 s apart) until
 the run's deadline.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`retainedResume`](runtime.md#retainedresume-3)

##### retainRestorePoint?

> `readonly` `optional` **retainRestorePoint?**: `boolean`

With a releasing settlement, keep the root owner's restore point for a later reopen: its newest
workspace checkpoint whose delete was never sent, the environment it was taken from and the
owner's latest environment, each journaled `kept for reopen: restore point <id>`. A reopen
continues in the kept environment while the provider reports it running, else in a new one
created from the checkpoint. The caller owns their end. Default `false`.
See `SupervisorOpts.retainRestorePoint`.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`retainRestorePoint`](runtime.md#retainrestorepoint-2)

##### resolveDriveHarness?

> `readonly` `optional` **resolveDriveHarness?**: [`ResolveDriveHarness`](#resolvedriveharness-2)

Resolve one custom external-harness session per trusted manager identity. Use this instead of
`driveHarness` when recursive managers must be independently steerable.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`resolveDriveHarness`](runtime.md#resolvedriveharness-1)

##### driveHarnessMaterialization?

> `readonly` `optional` **driveHarnessMaterialization?**: [`ProfileMaterializationContract`](agent.md#profilematerializationcontract)

Required with a custom `driveHarness` or `resolveDriveHarness`: declares which complete
AgentProfile axes that path really applies. Built-in bridge driving supplies its own
full-profile contract.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`driveHarnessMaterialization`](runtime.md#driveharnessmaterialization-1)

##### resolveSupervisorTools?

> `readonly` `optional` **resolveSupervisorTools?**: [`ResolveSupervisorTools`](runtime.md#resolvesupervisortools-2)

Resolve product-owned tools from the exact trusted manager context. The same descriptors and
handlers are bound to router and external-harness managers; resolution happens once per node.
Each handler receives that manager scope's live cancellation signal in its trusted invocation
context, including recursive parent and root cascades, plus `context.verbs` — that manager's
own coordination verbs, callable in code so a product tool can COMPOSE its children (fan out,
chain, join, retry) in one tool call instead of one model turn per verb. Every verb crosses
the same authorizeSpawn / security / allowedModels gate, pool reservation, worker-slot
queue, journal, and bus the MCP verb crosses, at every depth and on both arms.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`resolveSupervisorTools`](runtime.md#resolvesupervisortools-1)

##### servesToolNames?

> `readonly` `optional` **servesToolNames?**: readonly `string`[]

Product tool vocabulary across nodes for spawn preflight; actual grants remain per node.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`servesToolNames`](runtime.md#servestoolnames-1)

##### escalateQuestion?

> `readonly` `optional` **escalateQuestion?**: [`EscalateQuestion`](#escalatequestion-2)

Where an `ask_parent` question goes when it leaves a manager (see [EscalateQuestion](#escalatequestion-2)).

Installed on EVERY manager of the run, at every depth, so a driver's escalation reaches the
product's own inbox — a UI, an operator queue, a human. Omit and every manager reports
`outcome: 'no-parent'` on `ask_parent`, which is the honest reading when nothing above it is
listening: the runtime routes no question to a parent by itself.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`escalateQuestion`](runtime.md#escalatequestion-1)

##### onCoordinationEvent?

> `readonly` `optional` **onCoordinationEvent?**: (`context`, `eventId`, `record`) => `void` \| `Promise`\<`void`\>

Awaited product transaction hook for every coordination record. `eventId` is stable across a
lost acknowledgement and durable restart; the record is not pull-visible until this commits.
With a `runDir`, a question is in the coordination log before this is called with it. A resumed
run calls it again, with the same `eventId`, for each question the log does not show decided,
and does not wait: it may run beside other calls, and if it throws, the log gets an undelivered
`escalation` and the next resume calls again. If you already have an answer, send it again,
after `onControlReady`: the repeated call may come before the control address exists. An answer
sent as a steer or by a parent manager is not in that log, so its question comes again.

###### Parameters

###### context

[`SupervisorNodeContext`](runtime.md#supervisornodecontext)

###### eventId

`` `sha256:${string}` ``

###### record

[`BusRecord`](runtime.md#busrecord)\<[`CoordinationEvent`](runtime.md#coordinationevent)\>

###### Returns

`void` \| `Promise`\<`void`\>

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`onCoordinationEvent`](runtime.md#oncoordinationevent-1)

##### extraTools?

> `readonly` `optional` **extraTools?**: readonly `object`[]

WORK tools the supervisor may call DIRECTLY — so a recursive atom can ACT (do simple work
 itself) OR SPAWN (delegate when it needs parallelism), not be a pure manager. Pair with
 `executeExtraTool`. Router arm only (`profile.harness` omitted or `cli-base`).

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`extraTools`](runtime.md#extratools-2)

##### executeExtraTool?

> `readonly` `optional` **executeExtraTool?**: (`name`, `args`) => `Promise`\<`string` \| `null` \| `undefined`\>

Runs an `extraTools` call; null/undefined falls through to the coordination dispatch.

###### Parameters

###### name

`string`

###### args

`Record`\<`string`, `unknown`\>

###### Returns

`Promise`\<`string` \| `null` \| `undefined`\>

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`executeExtraTool`](runtime.md#executeextratool-2)

##### perWorker?

> `readonly` `optional` **perWorker?**: [`Budget`](runtime.md#budget-11)

The root's default slice for a child whose manager names no `budget`. Defaults to a quarter
 of the part of the pool children may reserve (the pool less any owner share). A nested
 manager always divides its own slice that way; `spawn_worker`'s `budget` overrides per spawn.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`perWorker`](runtime.md#perworker-3)

##### reservationPolicy?

> `readonly` `optional` **reservationPolicy?**: [`RecursiveReservationPolicy`](runtime.md#recursivereservationpolicy)

Opt-in owner share: every manager, the root included, keeps this fraction of its own slice
 free of its children's reservations, so its own turns keep budget. Default slices shrink to fit
 beside it. Default: off.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`reservationPolicy`](runtime.md#reservationpolicy-3)

##### deadlineCheckIn?

> `readonly` `optional` **deadlineCheckIn?**: [`DeadlineCheckIn`](#deadlinecheckin-2)

What a child's own time box (a `spawn_worker` `budget.deadlineMs`) does. Default: a check-in;
 the child is told to save its state and submit what it has, and is stopped only once it then
 makes no progress for 30 min. `false` stops it at the time box. The run's own deadline always
 stops every node. See `deadline.ts` `DeadlineCheckIn`.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`deadlineCheckIn`](runtime.md#deadlinecheckin-3)

##### budgetStopHoldMs?

> `readonly` `optional` **budgetStopHoldMs?**: `number`

How long a keyed worker whose turn ended over its budget keeps its environment for a
 `spawn_worker` of the same key with a larger budget to continue the same session (ms).
 Default 600,000; `0` keeps none. Released earlier by `cancel_worker` or the run's end.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`budgetStopHoldMs`](runtime.md#budgetstopholdms-3)

##### judgeWorker?

> `readonly` `optional` **judgeWorker?**: [`JudgeWorker`](runtime.md#judgeworker-2)

Judge a finished worker whose manager named `goodWhen` on `spawn_worker`, at every depth and
 before the worker's environment is released. The answer is journaled on the worker's `settled`
 record and shown to its manager. It never changes `valid`, `score`, selection, retries or what
 runs next, and a judge that throws or takes over two minutes leaves the output `not-judged`. A
 worker without `goodWhen` is recorded `not-judged` and waits for nothing.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`judgeWorker`](runtime.md#judgeworker-4)

##### runtimeLimits?

> `readonly` `optional` **runtimeLimits?**: [`RuntimeLimits`](runtime.md#runtimelimits)

Named per-call bounds for this run, by name (`RUNTIME_LIMITS` lists them with their
 defaults): a number in the name's unit, `'unlimited'`, or `null` for the default. Every call
 the run makes reads them; an invalid value is refused before any compute. See
 `runtime-limits.ts`; `withRuntimeLimits` sets the same limits around any other entry.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`runtimeLimits`](runtime.md#runtimelimits-2)

##### workerSlots?

> `readonly` `optional` **workerSlots?**: `number` \| [`WorkerSlots`](#workerslots-2)

Bound on concurrently WORKING agents across the whole recursive tree: a number, or one
 `createWorkerSlots` allocator that several runs in this process share. A spawn past it keeps
 its budget slice and waits in a queue (deepest first) instead of being refused, and a manager
 lends its slot to its first running child, so nested waits cannot deadlock. The root holds no
 slot. Omit/`<= 0` = no bound (the conserved pool stays the only bound).

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`workerSlots`](runtime.md#workerslots-5)

##### environmentPlaces?

> `readonly` `optional` **environmentPlaces?**: `number` \| [`EnvironmentPlaces`](runtime.md#environmentplaces-2)

Opt-in bound on worker environments OPEN at once across the whole recursive tree, the root's
 own not counted: a number, or a `createEnvironmentPlaces` allocator, whose `open`, `waiting`
 and `waitsFor` a host can read. `workerSlots` bounds working agents, and a manager that waits
 keeps its environment past it. Here a waiting manager checkpoints its workspace, gives its
 environment back and continues in a new one, so a team of any depth finishes with one. A
 manager's environment that failed or expired is deleted while the run goes on, not at its end,
 and files newer than its last checkpoint go with it (all of them when it has none). One whose
 checkpoint request has no answer first waits until the request counts as never made, ten times
 `workspace-checkpoint-seconds`; `waitsFor` of the allocator says so meanwhile. A place is free
 only once the provider confirms the environment gone, across a restart too: pass the same
 bound on `resume`, and keep the provider's `name` until then: after a rename the place stays
 held although the machine is deleted. Requires `backend: 'provider'` without shared boxes; a
 manager needs a provider that creates from a checkpoint (`create.workspaceCheckpoint`).
 On an allocator that runs share, a place follows the `runtimeLimits` of the run that holds it,
 and an agent learns of the other runs' places only how many do not come free. Places are asked
 for one at a time, so a slow checkpoint delays every other release.
 When every place is held by an environment that cannot be given back, each worker that waits
 ends `down` with an `EnvironmentPlaceError` that names them. One such environment is that of an
 execution still in doubt under `retainedAtSettlement: 'keep'`, which only a resume may end.
 Another is one that the provider closed without proof that its agent stopped: deleting it
 frees nothing, and only a larger bound makes room.
 A create that was cut off and then refused for room counts as never made after ten minutes in
 which the provider lists nothing for it. A provider without `list` cannot show a machine that
 it made after all, so there is a small risk that one runs on, uncounted.
 An in-process `awaitSettlement` is refused in a turn that holds an environment.
 Omit = no bound.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`environmentPlaces`](runtime.md#environmentplaces-4)

##### analysts?

> `readonly` `optional` **analysts?**: `string` \| [`AnalystRegistry`](runtime.md#analystregistry)

Analyst lenses available to the driver. Required for `analyzeOnSettle`. Unset → status quo
 (the driver receives settled worker outputs, no analyst findings). A `string` names an entry in
 `registry.analysts`.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`analysts`](runtime.md#analysts-4)

##### analyzeOnSettle?

> `readonly` `optional` **analyzeOnSettle?**: readonly (`string` \| [`AnalyzeOnSettleRoute`](#analyzeonsettleroute))[]

Analyst kind ids run AUTOMATICALLY when a worker settles `done` — each re-enters as a `finding`
 the driver receives in its next wake and composes its next steer from. The self-improving UP-leg,
 threaded to the driver at this level (propagate to sub-drivers via a recursive `makeWorkerAgent`).
 Omit/empty = status quo (no analyst feed). Requires `analysts`.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`analyzeOnSettle`](runtime.md#analyzeonsettle)

##### mapOnSettle?

> `readonly` `optional` **mapOnSettle?**: readonly [`MapOnSettleRoute`](#maponsettleroute)[]

Maps the runtime expands when their source worker settles: fan-out over a list in the
 source's result, then one join. An AgentGraph's `maps` edges set it; see `MapOnSettleRoute`.
 Omit = none.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`mapOnSettle`](runtime.md#maponsettle)

##### routeFlow?

> `readonly` `optional` **routeFlow?**: [`RouteFlow`](https://github.com/tangle-network/agent-runtime/blob/main/src/mcp/tools/coordination-route-contracts.ts)

The flow the root manager runs: an AgentGraph with `entry` sets it, together with its
 runtime-owned root, which makes no model call. See `RouteFlow`. Omit = none.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`routeFlow`](runtime.md#routeflow)

##### checkNodes?

> `readonly` `optional` **checkNodes?**: [`GraphCheckNodes`](runtime.md#graphchecknodes)

The leaves of `routeFlow`'s check nodes: a route spawn of one runs its command, not an agent.
 An AgentGraph's check nodes set it. Omit = none.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`checkNodes`](runtime.md#checknodes)

##### deriveNodes?

> `readonly` `optional` **deriveNodes?**: [`GraphDeriveNodes`](runtime.md#graphderivenodes)

The derive nodes of `routeFlow`: each spawn of one memoizes through the run's derivation
 ledger. An AgentGraph's derive declarations set it. Omit = none.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`deriveNodes`](runtime.md#derivenodes)

##### decideGate?

> `readonly` `optional` **decideGate?**: [`DecideGate`](https://github.com/tangle-network/agent-runtime/blob/main/src/mcp/tools/coordination-route-contracts.ts)

Answers each gate visit of `routeFlow`; `runGraph` sets it from `RunGraphOptions.decideGate`,
 replaying a decision the run journal already holds. Omit = none.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`decideGate`](runtime.md#decidegate-1)

##### watchWorkers?

> `readonly` `optional` **watchWorkers?**: [`WorkerWatchOptions`](#workerwatchoptions)

Watch every worker's LIVE tool trace with the online detector panel and raise a `finding` the
moment one loops or error-storms — so the supervisor learns it mid-run (in its next wake)
instead of at settle. Pairs with a steerable worker: the finding is the evidence, `steer_agent`
is the correction. Requires a backend whose executor exposes a trace source (the steerable
sandbox worker and the pi wrapper do); other runtimes are simply not watched.

Omit = off (status quo — no online watching, no extra events).

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`watchWorkers`](runtime.md#watchworkers-1)

##### stallAfterMs?

> `readonly` `optional` **stallAfterMs?**: `number`

Idle time after which `observe_agent` reports a running worker as `stalled`. A derived read
 at observation time — nothing is killed or retried. Omit = the runtime default.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`stallAfterMs`](runtime.md#stallafterms-3)

##### wake?

> `readonly` `optional` **wake?**: [`ManagerWakePolicy`](#managerwakepolicy)

How Runtime wakes a manager that ended its turn with work open: the heartbeat, the debounce
 that coalesces events into one wake, and the deadline warning. Omit = the defaults in
 `./wake` (15 min, 2 s, 15 min).

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`wake`](runtime.md#wake-1)

##### continuityByProfile?

> `readonly` `optional` **continuityByProfile?**: `Readonly`\<`Record`\<`string`, [`ContinuityMode`](#continuitymode)\>\>

Default continuity per worker PROFILE NAME: `'resume'` makes each spawn of that name after
 the first re-attach to the node's most recent SETTLED worker — a NEW live worker whose spawn
 context carries the prior worker's identity (`WorkerSpawnContext.resume`), which the executor
 seam re-attaches with. `spawn_worker`'s per-call `continuity` argument overrides in either
 direction; `runGraph` derives this from delegates-edge `continuity`. Omit = every spawn is
 `'fresh'` (status quo). See `CoordinationToolsOptions.continuityByProfile` for the
 refusal semantics (no-prior / while-live / with-key) and the process-local resume boundary.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`continuityByProfile`](runtime.md#continuitybyprofile)

##### blobs?

> `readonly` `optional` **blobs?**: [`ResultBlobStore`](runtime.md#resultblobstore)

Worker output store. Defaults to in-memory.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`blobs`](runtime.md#blobs-8)

##### parking?

> `readonly` `optional` **parking?**: [`RunParkingPolicy`](#runparkingpolicy)

Hand a run whose every live node only waits to the caller's existing keeper: the root on a
long wait, any node on a seat reset at least SEAT_PARK_MIN_MS (5 min) away. Requires runDir
or a SQL runContext. Rejects with RunParkedError after the idle threshold, retaining wakeAt in
the spawn journal without writing a terminal result. The caller must handle parking and
resume the same run (runDir or runContext, and runId) at wakeAt; an earlier resume rejects
again at once. Omit to keep waits in this process.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`parking`](runtime.md#parking-1)

##### resume?

> `readonly` `optional` **resume?**: `boolean`

Advanced test seam: opt into resume-first when the durable stores are caller-supplied
(`journal` + `blobs` / `runContext`) instead of derived from `runDir`. The normal durable path
is `runDir` or a `runContext` (see `docs/durability.md`). Exactly what the file
context sets automatically: load the prior tree for `runId` before starting fresh, refuse a
reused id without it. Ignored when `runDir` is also set — the file context owns the flag.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`resume`](runtime.md#resume-9)

##### segment?

> `readonly` `optional` **segment?**: `object`

The segment this entry runs the root in. A run keeps one id for its whole life: a turn that
ends, a lost stream and a dead supervisor are boundaries between entries, and a resume may move
the root to another model, provider, reasoning effort or harness, or onto another stack, as a
new segment of the same run. `profile` stays the root profile the run recorded, so its identity,
coordination owner and settled children resume unchanged; the root executes that profile with
`model.provider`, `model.default`, `model.reasoningEffort` and `harness` replaced where given. `stack` names the
package versions the caller runs this entry under, its Runtime among them; Runtime records it
and never reads it. When the segment differs from the one the run last ran, the journal gains
one `root-segment` record with the time and `reason`. A different task, or any other profile
change, is still a resume identity mismatch: that is a new run. A fresh run records its first
segment and refuses a model or harness change: a new run takes them from its profile.

A harness change starts a new native session: a session of one harness cannot continue in
another. The root re-enters with its objective and the run's state, in a workspace restored
from its latest checkpoint when the provider holds one.

###### provider?

> `readonly` `optional` **provider?**: `string`

###### model?

> `readonly` `optional` **model?**: `string`

###### reasoningEffort?

> `readonly` `optional` **reasoningEffort?**: `"medium"` \| `"none"` \| `"minimal"` \| `"low"` \| `"high"` \| `"xhigh"` \| `"ultracode"`

###### harness?

> `readonly` `optional` **harness?**: `"opencode"` \| `"claude-code"` \| `"kimi-code"` \| `"codex"` \| `"amp"` \| `"factory-droids"` \| `"pi"` \| `"prime"` \| `"hermes"` \| `"openclaw"` \| `"nanoclaw"` \| `"nanocode"` \| `"exo"` \| `"acp"` \| `"cursor"` \| `"grok"` \| `"cli-base"` \| `"gemini"` \| `"github-copilot"` \| `"qwen-code"` \| `"deepseek-harness"` \| `"goose"` \| `"antigravity"` \| `"bionic"`

###### stack?

> `readonly` `optional` **stack?**: `Readonly`\<`Record`\<`string`, `string`\>\>

###### reason

> `readonly` **reason**: `string`

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`segment`](runtime.md#segment-1)

##### steerDir?

> `readonly` `optional` **steerDir?**: `string`

Durable steer directory when it differs from the run-control directory.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`steerDir`](runtime.md#steerdir-1)

##### journal?

> `readonly` `optional` **journal?**: [`SpawnJournal`](runtime.md#spawnjournal)

Override the spawn journal directly (advanced; `runDir` is the ordinary durable path). Pair
 with `blobs` — a journal whose result payloads live in a different store cannot replay.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`journal`](runtime.md#journal-6)

##### stopRule?

> `readonly` `optional` **stopRule?**: [`StopRule`](runtime.md#stoprule-1) \| \{ `plateau`: [`PlateauOptions`](runtime.md#plateauoptions); \}

PROGRESS-derived stop rule (BOTH arms). Ends a run that has stopped LEARNING before it
exhausts a ceiling — the answer to "a run should end because it is done or stuck, not because
it ran out". It composes with the budget guards and can never override one.

The evaluation boundary differs by arm because the loop does: a router-brained supervisor is
evaluated before each of its own inference turns; a harness-brained supervisor is evaluated on
each worker settle, and a stop aborts its stop signal so the harness ends at its next turn
boundary. Both arms fold the same settled ledger through the same evaluator.

Build it from `supervise/stop-rules`: `plateau({window, minDelta})`,
`noProgressFor({ms, settles})`, `allWorkersStalled({...})`, combined with `anyOf`/`allOf`. The
thresholds are policy and stay with you; the enforcement lives in the runtime. Omit = ceilings
only (unchanged behavior).

A record may declare the plateau rule as data, `{ plateau: { window, minDelta } }`, so no
product module builds it.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`stopRule`](runtime.md#stoprule-2)

##### onProgressStop?

> `readonly` `optional` **onProgressStop?**: (`reason`) => `void`

One-shot notification of WHY a `stopRule` ended the run (BOTH arms) — so a caller records the
 reason instead of inferring an early stop from an unexhausted budget.

###### Parameters

###### reason

`string`

###### Returns

`void`

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`onProgressStop`](runtime.md#onprogressstop-1)

##### maxDepth?

> `readonly` `optional` **maxDepth?**: `number`

Recursion ceiling for the tree (root = 0). The conserved pool is what bounds depth, since each
 level's slice comes out of the level above; this only stops a runaway recursion. Omit =
 `DEFAULT_MAX_DEPTH` (16).

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`maxDepth`](runtime.md#maxdepth-4)

##### maxTurns?

> `readonly` `optional` **maxTurns?**: `number`

Turn cap for the supervisor's OWN loop (BOTH arms). Router arm: inference turns of the
 driver's tool loop. Harness arm: turns the harness reports, counted off its `iteration`
 stream — reaching the cap aborts the stop signal, so the harness ends at its next turn
 boundary rather than mid-request. `0` lifts the cap on both arms and leaves the conserved
 pool, the deadline, and abort as the bounds; a negative value is refused. Omit = the router
 arm's default cap, and no turn cap on the harness arm.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`maxTurns`](runtime.md#maxturns-2)

##### compaction?

> `readonly` `optional` **compaction?**: [`ToolLoopCompactionOptions`](#toolloopcompactionoptions)

Give the supervisor brain a chapter-lifecycle on its OWN context window (ROUTER ARM ONLY —
 a harness owns its own context window and its own compaction, so this is refused for a
 harness-brained supervisor rather than silently ignored): once its coordination transcript
 exceeds `thresholdTokens` it distills to a compact progress note and continues, instead of
 re-billing the whole transcript every turn (the cost that makes the LLM-brain front door lose
 to a dumb-Ralph respawn). The live `Scope` roster is the durable state across chapters.
 Default off. `distill` defaults to a brain self-summary + the settled-worker roster.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`compaction`](runtime.md#compaction-1)

##### runId?

> `readonly` `optional` **runId?**: `string`

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`runId`](runtime.md#runid-22)

##### now?

> `readonly` `optional` **now?**: () => `number`

###### Returns

`number`

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`now`](runtime.md#now-16)

##### allowedModels?

> `readonly` `optional` **allowedModels?**: readonly `string`[]

Restrict the run to this subset of models. When set, every configured model — the
 supervisor router model, the profile's model, and the backend's model — must be a member,
 or `supervise()` throws a `ConfigError` before any compute is spent. Unset = unrestricted.

 This is a MODEL-ID filter, not a route filter. The compared values are the bare ids a profile
 declares — `model.default`, `model.small`, `subagents[].model`, `modes[].model`. The composed
 wire id (`harness/provider/model`) is never built here and never compared, so an entry written
 in qualified form matches nothing, and a child that names an allowed id is admitted whatever
 harness and provider its own profile declares. Pin the route with `authorizeSpawn`: it reads
 the authored child profile and may refuse the spawn before any reservation.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`allowedModels`](runtime.md#allowedmodels-2)

##### finalizer?

> `readonly` `optional` **finalizer?**: `string` \| [`SupervisorFinalizer`](runtime.md#supervisorfinalizer)

How the settled-worker ledger becomes the run's output. Default `bestDelivered` — the single
 highest-scoring DELIVERED child (the exact behavior every existing caller had). Alternatives:
 `collectDelivered` (every verified distinct output with provenance — a Pareto set / recorded
 disagreement) or a custom `SupervisorFinalizer`. Whatever the finalizer, it operates on
 structurally DELIVERED outputs only — an undelivered or invalid child stays ineligible. A
 `string` names an entry in `registry.finalizers`.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`finalizer`](runtime.md#finalizer-1)

##### hooks?

> `readonly` `optional` **hooks?**: [`RuntimeHooks`](index.md#runtimehooks)

Lifecycle observers for the whole recursive tree (`Scope` re-seeds them into every nested
 scope). Composed with the `otel` recorder below when both are set. Omit = no observers, which
 is the behavior every existing caller has.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`hooks`](runtime.md#hooks-9)

##### otel?

> `readonly` `optional` **otel?**: `Omit`\<[`SupervisorSpanOptions`](runtime.md#supervisorspanoptions), `"runId"` \| `"now"` \| `"namespace"`\>

OPT-IN OTLP tracing: emit one span per supervised node (opened at spawn, closed at settle,
parented to its parent node's span) plus an `LLM` child span per metered driver turn, so the
tree is readable by any trace viewer instead of only by a journal parser. See `otel-spans.ts`.

Omit and the run emits nothing, allocates no recorder, and installs no hook — telemetry is
never a default. Present with no reachable endpoint (no `exportConfig.endpoint` and no
`OTEL_EXPORTER_OTLP_ENDPOINT`) is also a no-op. The spawn journal is untouched either way:
spans are telemetry, never the replay/resume record.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`otel`](runtime.md#otel-1)

***

### SupervisedPursuitResult

#### Type Parameters

##### Result

`Result`

#### Properties

##### result

> `readonly` **result**: `Result`

##### pursuit

> `readonly` **pursuit**: [`PursuitProjection`](#pursuitprojection)

##### observerPath

> `readonly` **observerPath**: `string`

##### settlePath

> `readonly` **settlePath**: `string`

`result.json` in the run directory: `result` as canonical JSON, written once at settle.

##### versions?

> `readonly` `optional` **versions?**: [`PursuitVersionChain`](#pursuitversionchain)

The version chain, when the call set `versions`.

***

### SuperviseGraphPursuitOptions

Options for [superviseGraphPursuit](#supervisegraphpursuit): every `runGraph` option, plus the pursuit identity,
 the run directory this execution owns, and optional observer delivery.

#### Extends

- [`RunGraphOptions`](runtime.md#rungraphoptions)

#### Properties

##### pursuitId

> `readonly` **pursuitId**: `string`

Stable objective identity spanning concrete Runtime runs.

##### runDir

> `readonly` **runDir**: `string`

The directory this execution owns: journal, blobs, observer journal, lock and terminal
 records. Re-running the same `runDir` and `runId` resumes an unsettled graph; a settled
 graph requires an explicit `reopen`.

###### Overrides

[`SuperviseOptions`](runtime.md#superviseoptions).[`runDir`](runtime.md#rundir-2)

##### retainedAtSettlement?

> `readonly` `optional` **retainedAtSettlement?**: `"release"`

Always `'release'`, as for [supervisePursuit](#supervisepursuit).

###### Overrides

[`SuperviseOptions`](runtime.md#superviseoptions).[`retainedAtSettlement`](runtime.md#retainedatsettlement-2)

##### observerDelivery?

> `readonly` `optional` **observerDelivery?**: [`PursuitObserverDelivery`](#pursuitobserverdelivery)

As for [supervisePursuit](#supervisepursuit).

##### reopen?

> `readonly` `optional` **reopen?**: [`RunReopen`](#runreopen)

Explicitly reopen a settled segment under this graph's existing run id and journal.

##### backend?

> `readonly` `optional` **backend?**: [`ExecutorConfig`](runtime.md#executorconfig)

The backend drives managed flow nodes and supplies the default worker executor.
 A custom `makeLeafAgent` overrides leaf execution only. The backend still receives
 the graph JSON contract for managed nodes, including workers with coordination tools
 or execution seats. Supply at least one of `backend` and `makeLeafAgent`.

###### Inherited from

[`RunGraphOptions`](runtime.md#rungraphoptions).[`backend`](runtime.md#backend-4)

##### driverBackend?

> `readonly` `optional` **driverBackend?**: [`ExecutorConfig`](runtime.md#executorconfig)

WHERE the ROOT node's harness brain runs — forwarded to `supervise()` verbatim (see
 `SuperviseOptions.driverBackend`). Needed when the root node's profile declares an external
 harness (`codex`, `claude-code`, `opencode`): that root is driven by the harness, not by the
 router brain, and automatic execution supports a local `bridge`. Unlike `supervise()`, this
 does NOT default to `backend`: a graph's `backend` places WORKER nodes, so the root driver
 is selected only by this field. Omit = no harness driver, which is correct for a root whose
 `profile.harness` is omitted or `cli-base` (that root runs on the router brain).

###### Inherited from

[`RunGraphOptions`](runtime.md#rungraphoptions).[`driverBackend`](runtime.md#driverbackend)

##### makeLeafAgent?

> `readonly` `optional` **makeLeafAgent?**: [`MakeWorkerAgent`](runtime.md#makeworkeragent)

Leaf-execution override (offline tests / advanced). `runGraph` still owns node pinning,
 directive delivery, and the edge ledger AROUND this seam — only the leaf `act` is yours.
 Slots INSIDE the kernel's authorized path (`SuperviseOptions.makeLeafAgent`), so a node that
 declares the spawn tool still becomes a nested supervisor even under an offline leaf.

###### Inherited from

[`RunGraphOptions`](runtime.md#rungraphoptions).[`makeLeafAgent`](runtime.md#makeleafagent)

##### brain?

> `readonly` `optional` **brain?**: [`ToolLoopChat`](runtime.md#toolloopchat)

The ROOT driver's inference seam — a caller-owned `ToolLoopChat` that makes every root
 model call. Use it when the root's decisions must be caller-owned orchestration (a
 deterministic conversation driver, a persona loop with its own LLM calls) rather than a
 router-derived model call. The graph machinery around the seam is unchanged: node pinning,
 directive delivery, the edge ledger, and the journal twin all run the same shipped path,
 and the root profile keeps prompt control (`prompt-control-execution` materialization —
 `systemPrompt`/`instructions` still apply). What moves to the caller with the brain:
 model selection and provider-identity validation (`expectedModel` cannot be enforced on a
 call the runtime did not place) and per-turn usage reporting (a brain that reports no
 usage meters nothing into the pool). Omit = the router brain derived from the root
 profile — the unchanged default. Mutually exclusive with `driverBackend`, and refused
 when the root profile declares an external harness (that root is driven BY the harness).

###### Inherited from

[`RunGraphOptions`](runtime.md#rungraphoptions).[`brain`](runtime.md#brain)

##### hooks?

> `readonly` `optional` **hooks?**: [`RuntimeHooks`](index.md#runtimehooks)

Caller-side runtime hooks (telemetry, policy, product extensions). Composed AFTER the
 graph's own spawn-binding hook on the SAME event stream — the graph never swallows the
 seam supervise() exposes.

###### Inherited from

[`RunGraphOptions`](runtime.md#rungraphoptions).[`hooks`](runtime.md#hooks-6)

##### onCoordinationEvent?

> `readonly` `optional` **onCoordinationEvent?**: (`context`, `eventId`, `record`) => `void` \| `Promise`\<`void`\>

Commit each product coordination record before graph routing and flow observation.

###### Parameters

###### context

[`SupervisorNodeContext`](runtime.md#supervisornodecontext)

###### eventId

`` `sha256:${string}` ``

###### record

[`BusRecord`](runtime.md#busrecord)\<[`CoordinationEvent`](runtime.md#coordinationevent)\>

###### Returns

`void` \| `Promise`\<`void`\>

###### Inherited from

[`RunGraphOptions`](runtime.md#rungraphoptions).[`onCoordinationEvent`](runtime.md#oncoordinationevent)

##### analysts?

> `readonly` `optional` **analysts?**: [`AnalystRegistry`](runtime.md#analystregistry)

The analyst lens registry `analyzes` edges resolve against. ENVIRONMENT — needed only for
 lens analysts; an analyzes edge naming a graph NODE as its analyst needs no registry.

###### Inherited from

[`RunGraphOptions`](runtime.md#rungraphoptions).[`analysts`](runtime.md#analysts-1)

##### decideGate?

> `readonly` `optional` **decideGate?**: (`request`, `signal`) => `Promise`\<[`GateDecision`](runtime.md#gatedecision) \| `undefined`\>

Answers a flow gate while the process holds the run; the wait counts against its deadline.
 ENVIRONMENT, like `analysts`. With `runDir`, any process may answer first through
 `answerGate`; a gate with a `default` answers itself when that is due. Called for one gate at a
 time, so two open gates never prompt together; `signal` aborts once this answer is no longer
 wanted. A callback that only tells a person returns undefined, which leaves the answer to the
 other channels.

###### Parameters

###### request

[`GateRequest`](runtime.md#gaterequest)

###### signal

`AbortSignal`

###### Returns

`Promise`\<[`GateDecision`](runtime.md#gatedecision) \| `undefined`\>

###### Inherited from

[`RunGraphOptions`](runtime.md#rungraphoptions).[`decideGate`](runtime.md#decidegate)

##### registry?

> `readonly` `optional` **registry?**: [`PromptRegistry`](runtime.md#promptregistry)

Directive registry. Default: the seeded kernel registry (`kernelPromptRegistry()`).

 NOT `SuperviseOptions.registry`, which is the `SuperviseRegistry` name→value table for
 code-valued options. The two share a name and nothing else, and this one wins here — see
 `GRAPH_REFUSED_SUPERVISE_OPTIONS`.

###### Inherited from

[`RunGraphOptions`](runtime.md#rungraphoptions).[`registry`](runtime.md#registry-2)

##### journal?

> `readonly` `optional` **journal?**: [`SpawnJournal`](runtime.md#spawnjournal)

The run journal the edge ledger and every spawn/settle ride. Default: in-memory.

###### Inherited from

[`RunGraphOptions`](runtime.md#rungraphoptions).[`journal`](runtime.md#journal-2)

##### blobs?

> `readonly` `optional` **blobs?**: [`ResultBlobStore`](runtime.md#resultblobstore)

###### Inherited from

[`RunGraphOptions`](runtime.md#rungraphoptions).[`blobs`](runtime.md#blobs-3)

##### runId?

> `readonly` `optional` **runId?**: `string`

###### Inherited from

[`RunGraphOptions`](runtime.md#rungraphoptions).[`runId`](runtime.md#runid-16)

##### authorizeMessage?

> `readonly` `optional` **authorizeMessage?**: (`input`) => [`AuthorizedDownMessage`](#authorizeddownmessage)

Product authority over every steer/answer instruction (the filter seam). `runGraph` observes
 what it CHANGES: a narrowed instruction ledgers its steer traversal as `stripped`.

###### Parameters

###### input

[`DownMessageAuthorizationInput`](#downmessageauthorizationinput) & `object`

###### Returns

[`AuthorizedDownMessage`](#authorizeddownmessage)

###### Inherited from

[`RunGraphOptions`](runtime.md#rungraphoptions).[`authorizeMessage`](runtime.md#authorizemessage)

##### checkPlacement?

> `readonly` `optional` **checkPlacement?**: [`GraphCheckPlacement`](runtime.md#graphcheckplacement)

Where check nodes run: a fresh Sandbox box per check, created by `client` on the check account,
 from each node's `environment`. Absent = locally, in the run's working directory (a loopback
 Bridge `cwd` or a `cli-in-place` workspace).

###### Inherited from

[`RunGraphOptions`](runtime.md#rungraphoptions).[`checkPlacement`](runtime.md#checkplacement)

##### checkProcess?

> `readonly` `optional` **checkProcess?**: [`GraphCheckProcess`](https://github.com/tangle-network/agent-runtime/blob/main/src/runtime/supervise/stored-graph-check.ts)

Trusted process executor for a workspace already isolated by the evaluator.

###### Inherited from

[`RunGraphOptions`](runtime.md#rungraphoptions).[`checkProcess`](runtime.md#checkprocess)

##### checkArtifacts?

> `readonly` `optional` **checkArtifacts?**: [`AgentCandidateOutputArtifactPort`](candidate-execution.md#agentcandidateoutputartifactport)

Trusted readable artifact store for declared check outputs, retained before box cleanup.

###### Inherited from

[`RunGraphOptions`](runtime.md#rungraphoptions).[`checkArtifacts`](runtime.md#checkartifacts)

##### trigger?

> `readonly` `optional` **trigger?**: `Readonly`\<`Record`\<`string`, `unknown`\>\>

Structured event data for GRAPH_INPUT; bound to the run's task identity, never a shell slot.

###### Inherited from

[`RunGraphOptions`](runtime.md#rungraphoptions).[`trigger`](runtime.md#trigger-1)

##### derivations?

> `readonly` `optional` **derivations?**: [`DerivationLedger`](#derivationledger)

The derivation ledger the graph's `derive` nodes memoize through, shared across runs. Required
 when a node declares `derive`.

###### Inherited from

[`RunGraphOptions`](runtime.md#rungraphoptions).[`derivations`](runtime.md#derivations)

##### runContext?

> `readonly` `optional` **runContext?**: [`InMemoryRunContext`](runtime.md#inmemoryruncontext)

Whole-run persistence and ownership. SQL contexts are acquired before replay and compute.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`runContext`](runtime.md#runcontext-2)

##### rootHandle?

> `readonly` `optional` **rootHandle?**: [`RootHandle`](runtime.md#roothandle)\<`unknown`\>

Caller-created live handle for observing, steering, or cancelling this root manager. Runtime
attaches it before execution and detaches it after the join barrier.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`rootHandle`](runtime.md#roothandle-2)

##### signal?

> `readonly` `optional` **signal?**: `AbortSignal`

Caller-owned cancellation for the complete recursive run. Aborting it cascades through the
root scope and every live child, including acquisition and backend execution.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`signal`](runtime.md#signal-38)

##### execution?

> `readonly` `optional` **execution?**: [`AgentExecutionRef`](runtime.md#agentexecutionref)

Trusted candidate and pursuit attribution for the root. The runtime derives profile/task
digests itself from the exact detached values it executes.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`execution`](runtime.md#execution-5)

##### selectSeat?

> `readonly` `optional` **selectSeat?**: [`SelectSeat`](#selectseat-2)

Resolve an authored subscription stage to one eligible seat and a backend pinned to its
credential reference. The callback may report stage exhaustion with `resumeAt`; Runtime
advances the authored chain and never writes credentials into its record.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`selectSeat`](runtime.md#selectseat-1)

##### useProfilePrimarySeat?

> `readonly` `optional` **useProfilePrimarySeat?**: [`UseProfilePrimarySeat`](#useprofileprimaryseat-2)

Use the profile's exact harness and model as a single stage of `selectSeat` when the
profile has no authored seat chain. The host supplies the same policy on resume.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`useProfilePrimarySeat`](runtime.md#useprofileprimaryseat-1)

##### resolveDeliverable?

> `readonly` `optional` **resolveDeliverable?**: (`input`) => [`DeliverableSpec`](runtime.md#deliverablespec)\<`unknown`\> \| `null` \| `undefined`

Resolve the completion check for one exact authorized backend-derived child. The callback runs
after spawn authorization and receives a detached immutable context. It may return `undefined`
to use the run-wide `deliverable`, or `null` to omit this child's assignment check and continuation.
Null does not turn completion into acceptance or erase existing backend/descendant verdicts.
An unchecked child must declare compatible tools: disable inherited spawn rights and author its
coordination grants without `submit_result` or `read_continuation`. Explicit incompatible
grants remain refused; the authorized profile is never rewritten after this callback.

###### Parameters

###### input

[`AuthorizedSpawnContext`](#authorizedspawncontext)

###### Returns

[`DeliverableSpec`](runtime.md#deliverablespec)\<`unknown`\> \| `null` \| `undefined`

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`resolveDeliverable`](runtime.md#resolvedeliverable-1)

##### coordination?

> `readonly` `optional` **coordination?**: [`CoordinationTransportOptions`](#coordinationtransportoptions)

Where the coordination MCP binds when the supervisor is harness-driven. Omit = an ephemeral
 port on `127.0.0.1`, which an off-host root cannot reach. A non-loopback host is refused
 unless authentication is configured; provider managers also need a reachable public URL.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`coordination`](runtime.md#coordination-1)

##### peerMail?

> `readonly` `optional` **peerMail?**: `boolean` \| \{ `limits?`: `Partial`\<[`PeerMailLimits`](runtime.md#peermaillimits)\>; \}

OPT-IN peer mail for the run's workers: sibling-to-sibling `send_mail` / `read_mail`, bounded
 and audited (`CoordinationToolsOptions.peerMail`). The runtime mints one capability URL per
 spawn, serves the mail listener beside the coordination MCP, and hands each worker its
 endpoint on [runtime.WorkerSpawnContext.peerMailUrl](runtime.md#peermailurl).

 On the backend-derived worker path the runtime also MOUNTS that endpoint, the way a driver
 receives its coordination MCP: out of band on the bridge's `runtime_attachments`, so the
 authored profile digest never moves, and inside the leaf factory, so `authorizeSpawn` has
 already decided the profile. A `bridge` worker therefore calls `send_mail` / `read_mail` as
 native tools. `provider` workers mount it through their runtime MCP attachment capability. `router` and `router-tools` workers run no MCP client, so the URL
 stays the caller's to use; every other backend refuses the spawn rather than mint a
 capability it can never reach. A caller-owned `makeWorkerAgent` owns its own mount.

 Requires a harness-brained supervisor; a router-brained supervisor is refused rather than
 silently unmailed.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`peerMail`](runtime.md#peermail-2)

##### peerAudit?

> `readonly` `optional` **peerAudit?**: `boolean`

Let sibling root managers read each other's recorded evidence. No mutation or steering. Default false.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`peerAudit`](runtime.md#peeraudit-1)

##### traceTools?

> `readonly` `optional` **traceTools?**: `boolean`

False removes observe_agent/read_journal from the root and every authored descendant. Default true.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`traceTools`](runtime.md#tracetools-1)

##### recoverExecutor?

> `readonly` `optional` **recoverExecutor?**: [`ExecutorFactory`](runtime.md#executorfactory-1)\<`unknown`\>

Reconstruct executors for interrupted children on resume, for a run that owns its worker
 factory (`makeWorkerAgent`/`makeLeafAgent`). Backend-derived recursive managers register one
 automatically; a caller-owned factory cannot be, so a leaf whose execution can RE-ATTACH
 across a process boundary (a sandbox session, a CLI bridge session — an executor that
 journals its admission through the retained seam) needs this for a resume to recover the
 in-flight child instead of refusing its key `in-doubt`. The factory receives the
 reconstructed spec and the child's journaled context, including its prior admissions.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`recoverExecutor`](runtime.md#recoverexecutor-2)

##### profileSecurity?

> `readonly` `optional` **profileSecurity?**: `AgentProfileSecurityPolicy`

Security policy applied to every manager-authored child profile before budget reservation.
 The default blocks local and remote MCP, hooks, and connection grants. Pass an explicit
 allowlist to grant remote MCP hosts or other author-controlled capabilities.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`profileSecurity`](runtime.md#profilesecurity-1)

##### authorizeSpawn?

> `readonly` `optional` **authorizeSpawn?**: (`input`) => [`AuthorizedSpawn`](#authorizedspawn)

Product authority over one complete manager-authored spawn. The callback sees the detached,
 immutable profile, task, budget, label, and key together, so approving a profile cannot
 authorize a different task. Return the exact allowed profile (which may be narrowed) plus
 trusted candidate/pursuit attribution, or throw to refuse the whole spawn before reservation.

###### Parameters

###### input

###### profile

`AgentProfile`

###### parent

`AgentProfile`

###### parentIdentity

[`NodeExecutionIdentity`](runtime.md#nodeexecutionidentity)

Trusted identity of the manager authorizing this exact child.

###### parentNodeId

`string`

Concrete manager node; never accepted from model-authored tool arguments.

###### assignmentId

`string`

Stable manager-scoped assignment, including deterministic unkeyed siblings.

###### task

`unknown`

###### budget

[`Budget`](runtime.md#budget-11)

###### label

`string`

###### key?

`string`

###### depth

`number`

###### analyst?

`string`

Present (as the analyst id) only when the runtime's analyst-on-settle hook initiated this
 spawn — authored by the runtime, never accepted from a driver's tool arguments. A node-pinning
 authority reads it to admit the analyst node it would refuse as a driver-authored spawn.

###### map?

[`MapSpawnMarker`](runtime.md#mapspawnmarker)

Present only when a map route started this spawn — authored by the runtime, never accepted
 from tool arguments. A node-pinning authority reads it to admit the map's item or join.

###### route?

[`RouteSpawnMarker`](https://github.com/tangle-network/agent-runtime/blob/main/src/mcp/tools/coordination-route-contracts.ts)

Present only when a flow's entry or routes edge started this spawn — authored by the
 runtime, never accepted from tool arguments. A node-pinning authority reads it to admit the
 node the edge names.

###### continuity?

[`ContinuityMode`](#continuitymode)

The EFFECTIVE continuity of this spawn, resolved by the coordination layer.

###### Returns

[`AuthorizedSpawn`](#authorizedspawn)

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`authorizeSpawn`](runtime.md#authorizespawn-1)

##### router?

> `readonly` `optional` **router?**: [`RouterTransportConfig`](runtime.md#routertransportconfig)

The supervisor's router substrate (`profile.harness` omitted or `cli-base`). The profile's
 model wins.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`router`](runtime.md#router-4)

##### profileGuidance?

> `readonly` `optional` **profileGuidance?**: `"profile-kb"`

OPT-IN standing guidance from the profile knowledge base
 (`@tangle-network/agent-interface/profile-kb`). `'profile-kb'` composes harness guidance,
 then model guidance, then the profile's own text into the root profile and into every
 profile a manager spawns, before identity is fixed, so receipts bind the prompt that ran.
 Omit to run profiles exactly as authored: Runtime selects no standing guidance by itself.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`profileGuidance`](runtime.md#profileguidance-1)

##### graphRegistry?

> `readonly` `optional` **graphRegistry?**: `string`

The graph registry directory (`graph-registry`) whose stored graphs a manager's `run_graph`
 may start by `graphDigest`. Omit and `run_graph` takes graphs as data only.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`graphRegistry`](runtime.md#graphregistry-4)

##### driveHarness?

> `readonly` `optional` **driveHarness?**: [`DriveHarness`](runtime.md#driveharness-2)

Run an external-harness supervisor explicitly. Required for a remote sandbox; optional as a
 caller-owned override for a local bridge.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`driveHarness`](runtime.md#driveharness-1)

##### driverRetry?

> `readonly` `optional` **driverRetry?**: [`DriverRetryPolicy`](runtime.md#driverretrypolicy)

How hard a transiently-failed EXTERNAL driver is re-entered before the run ends
`driver-failed`. A harness process SIGKILLed at a bridge timeout, a stream cut mid-turn, or an
upstream 5xx used to end a run of arbitrary length while its budget and deadline sat almost
untouched (#741). A retry re-enters the driver over the SAME scope, coordination server, and
live children; the bridge backend reattaches the harness session by its durable execution id.

Runtime's own refusals (a validation guard, an exhausted budget, an abort, a client-side
transport status) are never retried — they were decisions. Retries stop at the budget, the
deadline, an abort, or a run of attempts that changed nothing at all.

Omit = retry under the defaults. `{ enabled: false }` = the historical behavior where the first
driver failure ends the run. Applies to the root manager and every recursive manager under it.

`driverRetry.pauseRootStops: true` pauses recoverable ROOT stops: no progress, attempt ceilings,
repeated failure, unresolved pending work and spent budget. Each journals one `paused` row
(`replacesStop`, `streak`, `resumeAt`) and waits 5 minutes, doubling to 60. Terminal refusals,
completion, cancellation and declared deadlines still end the run. A root steer ends any pause;
a pool awaiting a refund can pause again. A token or resource deficit that even a full refund
cannot clear ends the drive. Nested managers keep their stops and settle `down` for their
parent. Refused with `driverRetry.enabled: false`. Default off.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`driverRetry`](runtime.md#driverretry-1)

##### onDriverAttempt?

> `readonly` `optional` **onDriverAttempt?**: (`record`) => `void` \| `Promise`\<`void`\>

Per-attempt record for every external driver in the tree — what makes "failed after N
 attempts, last cause X" visible instead of one backend's last words.

###### Parameters

###### record

[`DriverAttemptRecord`](runtime.md#driverattemptrecord)

###### Returns

`void` \| `Promise`\<`void`\>

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`onDriverAttempt`](runtime.md#ondriverattempt-1)

##### continuation?

> `readonly` `optional` **continuation?**: [`ContinuationPolicy`](runtime.md#continuationpolicy)

How an EXTERNAL-harness manager with a completion check is sent back when its turn ends with
the check unmet: `maxBarren`, an optional deadline, and the continuation note's profile and
switches.

A harness owns its own turn loop, so it decides when it is finished — and it can decide that
while the run has produced nothing. Measured on discovery-lab (n = 1,422 settled
runs): 376 of 376 winning runs ended on the driver's own completion, and the completion gate
could only LABEL an undelivered result `valid:false`, never send the driver back for it. By
2026-09-24, 650 recorded inputs had chosen seven different re-prompt counts, and the note the
director heard held no line of the check's verdict.

A continuation is the retry path, not a second loop: same scope, same coordination server,
same live children, and the same budget, deadline, and abort bounds. There is no count: the
loop ends when the check passes, on cancellation, on the budget, or at this deadline when one
is set; with none, no clock ends the run. After
`maxBarren` turns in a row without progress, each further continuation waits a barren pause
first, journaled `barren-pause`. A turn that ends, a blocked tool, and a lost
stream are segment boundaries, never the end of the run. Runtime writes the note from the check's verdict (`src/runtime/supervise/continuation.ts`); the
profile owns its words, and `append` may add a section but never replace one.

Required with `deliverable` (or `resolveDeliverable`) for an external manager, and applied to
every external manager with a completion check in the tree. Refused for a router-brained
manager, which runs its turn loop in process.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`continuation`](runtime.md#continuation-5)

##### childSettleGraceMs?

> `readonly` `optional` **childSettleGraceMs?**: `number` \| `null`

How long live children may keep running after the root driver returns or fails, before the join
barrier cascades the abort into them. `null` waits until children settle or the caller cancels.
An explicit run deadline always wins. Omit/`0` = immediate teardown.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`childSettleGraceMs`](runtime.md#childsettlegracems-2)

##### teardownConfirmMs?

> `readonly` `optional` **teardownConfirmMs?**: `number`

How long settlement keeps retrying a child teardown the executor has not confirmed, with
exponential backoff, before naming the child in `teardownUnconfirmed` with the provider
environment ids a sweeper deletes. The window opens with the first release, which counts
against it, and no destroy wait outlasts the later of the window and one release wait
(90 s). In a run that keeps its retained environments, each destroy had its release wait
before the window opens, so none outlasts the window. `0` makes one attempt only. Default:
90000 (90 seconds). See `SupervisorOpts.teardownConfirmMs`.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`teardownConfirmMs`](runtime.md#teardownconfirmms-4)

##### retainedResume?

> `readonly` `optional` **retainedResume?**: [`RetainedResumeSettings`](runtime.md#retainedresumesettings)

How a released box's confirmation waits on a host that answers 503 with Retry-After. See
 `SupervisorOpts.retainedResume`. Default: honour every Retry-After (at least 1 s apart) until
 the run's deadline.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`retainedResume`](runtime.md#retainedresume-3)

##### retainRestorePoint?

> `readonly` `optional` **retainRestorePoint?**: `boolean`

With a releasing settlement, keep the root owner's restore point for a later reopen: its newest
workspace checkpoint whose delete was never sent, the environment it was taken from and the
owner's latest environment, each journaled `kept for reopen: restore point <id>`. A reopen
continues in the kept environment while the provider reports it running, else in a new one
created from the checkpoint. The caller owns their end. Default `false`.
See `SupervisorOpts.retainRestorePoint`.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`retainRestorePoint`](runtime.md#retainrestorepoint-2)

##### resolveDriveHarness?

> `readonly` `optional` **resolveDriveHarness?**: [`ResolveDriveHarness`](#resolvedriveharness-2)

Resolve one custom external-harness session per trusted manager identity. Use this instead of
`driveHarness` when recursive managers must be independently steerable.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`resolveDriveHarness`](runtime.md#resolvedriveharness-1)

##### driveHarnessMaterialization?

> `readonly` `optional` **driveHarnessMaterialization?**: [`ProfileMaterializationContract`](agent.md#profilematerializationcontract)

Required with a custom `driveHarness` or `resolveDriveHarness`: declares which complete
AgentProfile axes that path really applies. Built-in bridge driving supplies its own
full-profile contract.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`driveHarnessMaterialization`](runtime.md#driveharnessmaterialization-1)

##### resolveSupervisorTools?

> `readonly` `optional` **resolveSupervisorTools?**: [`ResolveSupervisorTools`](runtime.md#resolvesupervisortools-2)

Resolve product-owned tools from the exact trusted manager context. The same descriptors and
handlers are bound to router and external-harness managers; resolution happens once per node.
Each handler receives that manager scope's live cancellation signal in its trusted invocation
context, including recursive parent and root cascades, plus `context.verbs` — that manager's
own coordination verbs, callable in code so a product tool can COMPOSE its children (fan out,
chain, join, retry) in one tool call instead of one model turn per verb. Every verb crosses
the same authorizeSpawn / security / allowedModels gate, pool reservation, worker-slot
queue, journal, and bus the MCP verb crosses, at every depth and on both arms.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`resolveSupervisorTools`](runtime.md#resolvesupervisortools-1)

##### servesToolNames?

> `readonly` `optional` **servesToolNames?**: readonly `string`[]

Product tool vocabulary across nodes for spawn preflight; actual grants remain per node.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`servesToolNames`](runtime.md#servestoolnames-1)

##### escalateQuestion?

> `readonly` `optional` **escalateQuestion?**: [`EscalateQuestion`](#escalatequestion-2)

Where an `ask_parent` question goes when it leaves a manager (see [EscalateQuestion](#escalatequestion-2)).

Installed on EVERY manager of the run, at every depth, so a driver's escalation reaches the
product's own inbox — a UI, an operator queue, a human. Omit and every manager reports
`outcome: 'no-parent'` on `ask_parent`, which is the honest reading when nothing above it is
listening: the runtime routes no question to a parent by itself.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`escalateQuestion`](runtime.md#escalatequestion-1)

##### extraTools?

> `readonly` `optional` **extraTools?**: readonly `object`[]

WORK tools the supervisor may call DIRECTLY — so a recursive atom can ACT (do simple work
 itself) OR SPAWN (delegate when it needs parallelism), not be a pure manager. Pair with
 `executeExtraTool`. Router arm only (`profile.harness` omitted or `cli-base`).

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`extraTools`](runtime.md#extratools-2)

##### executeExtraTool?

> `readonly` `optional` **executeExtraTool?**: (`name`, `args`) => `Promise`\<`string` \| `null` \| `undefined`\>

Runs an `extraTools` call; null/undefined falls through to the coordination dispatch.

###### Parameters

###### name

`string`

###### args

`Record`\<`string`, `unknown`\>

###### Returns

`Promise`\<`string` \| `null` \| `undefined`\>

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`executeExtraTool`](runtime.md#executeextratool-2)

##### perWorker?

> `readonly` `optional` **perWorker?**: [`Budget`](runtime.md#budget-11)

The root's default slice for a child whose manager names no `budget`. Defaults to a quarter
 of the part of the pool children may reserve (the pool less any owner share). A nested
 manager always divides its own slice that way; `spawn_worker`'s `budget` overrides per spawn.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`perWorker`](runtime.md#perworker-3)

##### reservationPolicy?

> `readonly` `optional` **reservationPolicy?**: [`RecursiveReservationPolicy`](runtime.md#recursivereservationpolicy)

Opt-in owner share: every manager, the root included, keeps this fraction of its own slice
 free of its children's reservations, so its own turns keep budget. Default slices shrink to fit
 beside it. Default: off.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`reservationPolicy`](runtime.md#reservationpolicy-3)

##### deadlineCheckIn?

> `readonly` `optional` **deadlineCheckIn?**: [`DeadlineCheckIn`](#deadlinecheckin-2)

What a child's own time box (a `spawn_worker` `budget.deadlineMs`) does. Default: a check-in;
 the child is told to save its state and submit what it has, and is stopped only once it then
 makes no progress for 30 min. `false` stops it at the time box. The run's own deadline always
 stops every node. See `deadline.ts` `DeadlineCheckIn`.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`deadlineCheckIn`](runtime.md#deadlinecheckin-3)

##### budgetStopHoldMs?

> `readonly` `optional` **budgetStopHoldMs?**: `number`

How long a keyed worker whose turn ended over its budget keeps its environment for a
 `spawn_worker` of the same key with a larger budget to continue the same session (ms).
 Default 600,000; `0` keeps none. Released earlier by `cancel_worker` or the run's end.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`budgetStopHoldMs`](runtime.md#budgetstopholdms-3)

##### judgeWorker?

> `readonly` `optional` **judgeWorker?**: [`JudgeWorker`](runtime.md#judgeworker-2)

Judge a finished worker whose manager named `goodWhen` on `spawn_worker`, at every depth and
 before the worker's environment is released. The answer is journaled on the worker's `settled`
 record and shown to its manager. It never changes `valid`, `score`, selection, retries or what
 runs next, and a judge that throws or takes over two minutes leaves the output `not-judged`. A
 worker without `goodWhen` is recorded `not-judged` and waits for nothing.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`judgeWorker`](runtime.md#judgeworker-4)

##### runtimeLimits?

> `readonly` `optional` **runtimeLimits?**: [`RuntimeLimits`](runtime.md#runtimelimits)

Named per-call bounds for this run, by name (`RUNTIME_LIMITS` lists them with their
 defaults): a number in the name's unit, `'unlimited'`, or `null` for the default. Every call
 the run makes reads them; an invalid value is refused before any compute. See
 `runtime-limits.ts`; `withRuntimeLimits` sets the same limits around any other entry.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`runtimeLimits`](runtime.md#runtimelimits-2)

##### workerSlots?

> `readonly` `optional` **workerSlots?**: `number` \| [`WorkerSlots`](#workerslots-2)

Bound on concurrently WORKING agents across the whole recursive tree: a number, or one
 `createWorkerSlots` allocator that several runs in this process share. A spawn past it keeps
 its budget slice and waits in a queue (deepest first) instead of being refused, and a manager
 lends its slot to its first running child, so nested waits cannot deadlock. The root holds no
 slot. Omit/`<= 0` = no bound (the conserved pool stays the only bound).

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`workerSlots`](runtime.md#workerslots-5)

##### environmentPlaces?

> `readonly` `optional` **environmentPlaces?**: `number` \| [`EnvironmentPlaces`](runtime.md#environmentplaces-2)

Opt-in bound on worker environments OPEN at once across the whole recursive tree, the root's
 own not counted: a number, or a `createEnvironmentPlaces` allocator, whose `open`, `waiting`
 and `waitsFor` a host can read. `workerSlots` bounds working agents, and a manager that waits
 keeps its environment past it. Here a waiting manager checkpoints its workspace, gives its
 environment back and continues in a new one, so a team of any depth finishes with one. A
 manager's environment that failed or expired is deleted while the run goes on, not at its end,
 and files newer than its last checkpoint go with it (all of them when it has none). One whose
 checkpoint request has no answer first waits until the request counts as never made, ten times
 `workspace-checkpoint-seconds`; `waitsFor` of the allocator says so meanwhile. A place is free
 only once the provider confirms the environment gone, across a restart too: pass the same
 bound on `resume`, and keep the provider's `name` until then: after a rename the place stays
 held although the machine is deleted. Requires `backend: 'provider'` without shared boxes; a
 manager needs a provider that creates from a checkpoint (`create.workspaceCheckpoint`).
 On an allocator that runs share, a place follows the `runtimeLimits` of the run that holds it,
 and an agent learns of the other runs' places only how many do not come free. Places are asked
 for one at a time, so a slow checkpoint delays every other release.
 When every place is held by an environment that cannot be given back, each worker that waits
 ends `down` with an `EnvironmentPlaceError` that names them. One such environment is that of an
 execution still in doubt under `retainedAtSettlement: 'keep'`, which only a resume may end.
 Another is one that the provider closed without proof that its agent stopped: deleting it
 frees nothing, and only a larger bound makes room.
 A create that was cut off and then refused for room counts as never made after ten minutes in
 which the provider lists nothing for it. A provider without `list` cannot show a machine that
 it made after all, so there is a small risk that one runs on, uncounted.
 An in-process `awaitSettlement` is refused in a turn that holds an environment.
 Omit = no bound.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`environmentPlaces`](runtime.md#environmentplaces-4)

##### watchWorkers?

> `readonly` `optional` **watchWorkers?**: [`WorkerWatchOptions`](#workerwatchoptions)

Watch every worker's LIVE tool trace with the online detector panel and raise a `finding` the
moment one loops or error-storms — so the supervisor learns it mid-run (in its next wake)
instead of at settle. Pairs with a steerable worker: the finding is the evidence, `steer_agent`
is the correction. Requires a backend whose executor exposes a trace source (the steerable
sandbox worker and the pi wrapper do); other runtimes are simply not watched.

Omit = off (status quo — no online watching, no extra events).

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`watchWorkers`](runtime.md#watchworkers-1)

##### stallAfterMs?

> `readonly` `optional` **stallAfterMs?**: `number`

Idle time after which `observe_agent` reports a running worker as `stalled`. A derived read
 at observation time — nothing is killed or retried. Omit = the runtime default.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`stallAfterMs`](runtime.md#stallafterms-3)

##### wake?

> `readonly` `optional` **wake?**: [`ManagerWakePolicy`](#managerwakepolicy)

How Runtime wakes a manager that ended its turn with work open: the heartbeat, the debounce
 that coalesces events into one wake, and the deadline warning. Omit = the defaults in
 `./wake` (15 min, 2 s, 15 min).

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`wake`](runtime.md#wake-1)

##### parking?

> `readonly` `optional` **parking?**: [`RunParkingPolicy`](#runparkingpolicy)

Hand a run whose every live node only waits to the caller's existing keeper: the root on a
long wait, any node on a seat reset at least SEAT_PARK_MIN_MS (5 min) away. Requires runDir
or a SQL runContext. Rejects with RunParkedError after the idle threshold, retaining wakeAt in
the spawn journal without writing a terminal result. The caller must handle parking and
resume the same run (runDir or runContext, and runId) at wakeAt; an earlier resume rejects
again at once. Omit to keep waits in this process.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`parking`](runtime.md#parking-1)

##### resume?

> `readonly` `optional` **resume?**: `boolean`

Advanced test seam: opt into resume-first when the durable stores are caller-supplied
(`journal` + `blobs` / `runContext`) instead of derived from `runDir`. The normal durable path
is `runDir` or a `runContext` (see `docs/durability.md`). Exactly what the file
context sets automatically: load the prior tree for `runId` before starting fresh, refuse a
reused id without it. Ignored when `runDir` is also set — the file context owns the flag.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`resume`](runtime.md#resume-9)

##### segment?

> `readonly` `optional` **segment?**: `object`

The segment this entry runs the root in. A run keeps one id for its whole life: a turn that
ends, a lost stream and a dead supervisor are boundaries between entries, and a resume may move
the root to another model, provider, reasoning effort or harness, or onto another stack, as a
new segment of the same run. `profile` stays the root profile the run recorded, so its identity,
coordination owner and settled children resume unchanged; the root executes that profile with
`model.provider`, `model.default`, `model.reasoningEffort` and `harness` replaced where given. `stack` names the
package versions the caller runs this entry under, its Runtime among them; Runtime records it
and never reads it. When the segment differs from the one the run last ran, the journal gains
one `root-segment` record with the time and `reason`. A different task, or any other profile
change, is still a resume identity mismatch: that is a new run. A fresh run records its first
segment and refuses a model or harness change: a new run takes them from its profile.

A harness change starts a new native session: a session of one harness cannot continue in
another. The root re-enters with its objective and the run's state, in a workspace restored
from its latest checkpoint when the provider holds one.

###### provider?

> `readonly` `optional` **provider?**: `string`

###### model?

> `readonly` `optional` **model?**: `string`

###### reasoningEffort?

> `readonly` `optional` **reasoningEffort?**: `"medium"` \| `"none"` \| `"minimal"` \| `"low"` \| `"high"` \| `"xhigh"` \| `"ultracode"`

###### harness?

> `readonly` `optional` **harness?**: `"opencode"` \| `"claude-code"` \| `"kimi-code"` \| `"codex"` \| `"amp"` \| `"factory-droids"` \| `"pi"` \| `"prime"` \| `"hermes"` \| `"openclaw"` \| `"nanoclaw"` \| `"nanocode"` \| `"exo"` \| `"acp"` \| `"cursor"` \| `"grok"` \| `"cli-base"` \| `"gemini"` \| `"github-copilot"` \| `"qwen-code"` \| `"deepseek-harness"` \| `"goose"` \| `"antigravity"` \| `"bionic"`

###### stack?

> `readonly` `optional` **stack?**: `Readonly`\<`Record`\<`string`, `string`\>\>

###### reason

> `readonly` **reason**: `string`

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`segment`](runtime.md#segment-1)

##### steerDir?

> `readonly` `optional` **steerDir?**: `string`

Durable steer directory when it differs from the run-control directory.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`steerDir`](runtime.md#steerdir-1)

##### stopRule?

> `readonly` `optional` **stopRule?**: [`StopRule`](runtime.md#stoprule-1) \| \{ `plateau`: [`PlateauOptions`](runtime.md#plateauoptions); \}

PROGRESS-derived stop rule (BOTH arms). Ends a run that has stopped LEARNING before it
exhausts a ceiling — the answer to "a run should end because it is done or stuck, not because
it ran out". It composes with the budget guards and can never override one.

The evaluation boundary differs by arm because the loop does: a router-brained supervisor is
evaluated before each of its own inference turns; a harness-brained supervisor is evaluated on
each worker settle, and a stop aborts its stop signal so the harness ends at its next turn
boundary. Both arms fold the same settled ledger through the same evaluator.

Build it from `supervise/stop-rules`: `plateau({window, minDelta})`,
`noProgressFor({ms, settles})`, `allWorkersStalled({...})`, combined with `anyOf`/`allOf`. The
thresholds are policy and stay with you; the enforcement lives in the runtime. Omit = ceilings
only (unchanged behavior).

A record may declare the plateau rule as data, `{ plateau: { window, minDelta } }`, so no
product module builds it.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`stopRule`](runtime.md#stoprule-2)

##### onProgressStop?

> `readonly` `optional` **onProgressStop?**: (`reason`) => `void`

One-shot notification of WHY a `stopRule` ended the run (BOTH arms) — so a caller records the
 reason instead of inferring an early stop from an unexhausted budget.

###### Parameters

###### reason

`string`

###### Returns

`void`

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`onProgressStop`](runtime.md#onprogressstop-1)

##### maxDepth?

> `readonly` `optional` **maxDepth?**: `number`

Recursion ceiling for the tree (root = 0). The conserved pool is what bounds depth, since each
 level's slice comes out of the level above; this only stops a runaway recursion. Omit =
 `DEFAULT_MAX_DEPTH` (16).

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`maxDepth`](runtime.md#maxdepth-4)

##### maxTurns?

> `readonly` `optional` **maxTurns?**: `number`

Turn cap for the supervisor's OWN loop (BOTH arms). Router arm: inference turns of the
 driver's tool loop. Harness arm: turns the harness reports, counted off its `iteration`
 stream — reaching the cap aborts the stop signal, so the harness ends at its next turn
 boundary rather than mid-request. `0` lifts the cap on both arms and leaves the conserved
 pool, the deadline, and abort as the bounds; a negative value is refused. Omit = the router
 arm's default cap, and no turn cap on the harness arm.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`maxTurns`](runtime.md#maxturns-2)

##### compaction?

> `readonly` `optional` **compaction?**: [`ToolLoopCompactionOptions`](#toolloopcompactionoptions)

Give the supervisor brain a chapter-lifecycle on its OWN context window (ROUTER ARM ONLY —
 a harness owns its own context window and its own compaction, so this is refused for a
 harness-brained supervisor rather than silently ignored): once its coordination transcript
 exceeds `thresholdTokens` it distills to a compact progress note and continues, instead of
 re-billing the whole transcript every turn (the cost that makes the LLM-brain front door lose
 to a dumb-Ralph respawn). The live `Scope` roster is the durable state across chapters.
 Default off. `distill` defaults to a brain self-summary + the settled-worker roster.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`compaction`](runtime.md#compaction-1)

##### now?

> `readonly` `optional` **now?**: () => `number`

###### Returns

`number`

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`now`](runtime.md#now-16)

##### allowedModels?

> `readonly` `optional` **allowedModels?**: readonly `string`[]

Restrict the run to this subset of models. When set, every configured model — the
 supervisor router model, the profile's model, and the backend's model — must be a member,
 or `supervise()` throws a `ConfigError` before any compute is spent. Unset = unrestricted.

 This is a MODEL-ID filter, not a route filter. The compared values are the bare ids a profile
 declares — `model.default`, `model.small`, `subagents[].model`, `modes[].model`. The composed
 wire id (`harness/provider/model`) is never built here and never compared, so an entry written
 in qualified form matches nothing, and a child that names an allowed id is admitted whatever
 harness and provider its own profile declares. Pin the route with `authorizeSpawn`: it reads
 the authored child profile and may refuse the spawn before any reservation.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`allowedModels`](runtime.md#allowedmodels-2)

##### finalizer?

> `readonly` `optional` **finalizer?**: `string` \| [`SupervisorFinalizer`](runtime.md#supervisorfinalizer)

How the settled-worker ledger becomes the run's output. Default `bestDelivered` — the single
 highest-scoring DELIVERED child (the exact behavior every existing caller had). Alternatives:
 `collectDelivered` (every verified distinct output with provenance — a Pareto set / recorded
 disagreement) or a custom `SupervisorFinalizer`. Whatever the finalizer, it operates on
 structurally DELIVERED outputs only — an undelivered or invalid child stays ineligible. A
 `string` names an entry in `registry.finalizers`.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`finalizer`](runtime.md#finalizer-1)

##### otel?

> `readonly` `optional` **otel?**: `Omit`\<[`SupervisorSpanOptions`](runtime.md#supervisorspanoptions), `"runId"` \| `"now"` \| `"namespace"`\>

OPT-IN OTLP tracing: emit one span per supervised node (opened at spawn, closed at settle,
parented to its parent node's span) plus an `LLM` child span per metered driver turn, so the
tree is readable by any trace viewer instead of only by a journal parser. See `otel-spans.ts`.

Omit and the run emits nothing, allocates no recorder, and installs no hook — telemetry is
never a default. Present with no reachable endpoint (no `exportConfig.endpoint` and no
`OTEL_EXPORTER_OTLP_ENDPOINT`) is also a no-op. The spawn journal is untouched either way:
spans are telemetry, never the replay/resume record.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`otel`](runtime.md#otel-1)

***

### DurableCoordinationStreamIdentity

#### Properties

##### runId

> `readonly` **runId**: `string`

##### ownerIds

> `readonly` **ownerIds**: readonly `string`[]

Exact owner ids present in the side-log, sorted for deterministic display.

##### unscopedRecords

> `readonly` **unscopedRecords**: `number`

Records written before owner-scoped coordination identities were introduced.

##### recordCount

> `readonly` **recordCount**: `number`

***

### DurableSupervisionDiscovery

Identities discoverable from one `supervise({ runDir })` directory without
already knowing the root node or coordination run id stored inside it.

#### Properties

##### runDir

> `readonly` **runDir**: `string`

##### observer?

> `readonly` `optional` **observer?**: `object`

###### path

> `readonly` **path**: `string`

###### pursuitId

> `readonly` **pursuitId**: `string`

##### spawnJournalPath

> `readonly` **spawnJournalPath**: `string`

##### coordinationLogPath

> `readonly` **coordinationLogPath**: `string`

##### roots

> `readonly` **roots**: readonly `string`[]

##### rootsBegunAt

> `readonly` **rootsBegunAt**: readonly (`string` \| `null`)[]

`at` from each top-level root's `begin` record, index-aligned with `roots`.

##### coordinationStreams

> `readonly` **coordinationStreams**: readonly [`DurableCoordinationStreamIdentity`](#durablecoordinationstreamidentity)[]

***

### AnalyzeOnSettleRoute

One analyst-on-settle ROUTE: which lens runs (`kind`), over WHICH settled workers (`over`),
delivered to WHOM (`to`), wrapped in WHAT standing instruction (`directive`). The generalized
form of the bare-string entry — a string `k` is exactly `{ kind: k }`: every settle feeds the
lens and the findings go to the driver via the bus. This is the analyzes-edge of an agent
graph expressed at the coordination layer; the finding is ALWAYS also published on the bus
(the audit trail), routing adds delivery, never replaces the record.

#### Properties

##### at?

> `readonly` `optional` **at?**: `"worker"` \| `"manager-end"`

Analyze this manager's final output and settled-child references before it closes.
Requires an agent route; omitted means each eligible worker settlement.

##### statuses?

> `readonly` `optional` **statuses?**: readonly (`"done"` \| `"down"`)[]

Worker outcomes admitted to this route. Defaults to done; down includes failed attempts.

##### kind

> `readonly` **kind**: `string`

The analyst id: a lens id resolved against the `analysts` registry, or — when `agent` is
 present — the AGENT analyst's stable identity carried on its finding/steer events (it need
 not exist in any registry).

##### agent?

> `readonly` `optional` **agent?**: `AgentProfile`

Make this analyst a tool-equipped AGENT instead of a registry lens: on each matching settle
the runtime spawns this profile as a WORKER through the SAME spawn machinery a driver spawn
uses (`Scope.spawn` + the run's `makeWorkerAgent` seam) — so its spend reserves from the
conserved pool, its node is journaled and traced like any worker, and a node-pinning seam
sees the spawn context marker (`WorkerSpawnContext.analyst`). Its task is `directive` plus
the settled worker's tool-trace evidence; its settle OUTPUT is the findings, published as a
`finding` event (same canonicalization) and delivered per `to` exactly like registry-analyst
findings. A settle that failed publishes `{ analystRunFailed }`; a spawn the pool or fences
refuse publishes `{ analystSpawnRefused }` — observable, never a silent drop. An agent
analyst's settlement never enters the settled-worker ledger, never feeds the finalizer, and
never re-fires the analyst-on-settle hook (no analyst-on-analyst cascade by construction).

##### to?

> `readonly` `optional` **to?**: `string`

Deliver the findings to this live worker, named by its PROFILE NAME (the stable node
 identity a graph pins) or its spawn label. Omit = the driver (bus only). Delivery goes
 through the same authorization + steer machinery a driver-authored steer uses and is
 recorded as a `steer` event carrying `analyst`, so a routed delivery is observable and a
 failed one (`delivered: false`) is a recorded outcome, never a silent drop.

##### directive?

> `readonly` `optional` **directive?**: `string`

Standing instruction wrapped around the findings on a routed delivery — what the recipient
 should DO with the analysis. For an AGENT analyst (`agent` set) it is instead the analysis
 directive handed to the agent as its task; the routed delivery then carries the bare
 findings, because the directive was already consumed upstream. Omit = the bare findings
 JSON (and, for an agent analyst, a task of evidence only).

##### over?

> `readonly` `optional` **over?**: readonly `string`[]

Restrict which settled workers feed this lens, by profile name or spawn label. Omit =
 every settled `done` worker.

***

### WorkerWatchOptions

Online-detector wiring for spawned workers (`CoordinationToolsOptions.watchWorkers`).

#### Properties

##### detectors?

> `readonly` `optional` **detectors?**: readonly `StreamingDetector`[]

Detector panel; omit for the default stuck-loop + error-streak pair.

##### maxFindingsPerWorker?

> `readonly` `optional` **maxFindingsPerWorker?**: `number`

Raise at most this many findings per worker, so one pathological worker cannot flood the
 driver's inbox with the same signal every span. Default 3; `<= 0` = unlimited.

***

### MapOnSettleRoute

One map-on-settle ROUTE: the coordination form of an AgentGraph `maps` edge. When a worker whose
profile name is `from` settles `done`, the runtime resolves `pointer` in its result, refuses
anything but an array no longer than `maxItems`, and starts one item per element — the element
is the item's task — at most `concurrency` at a time. Once every item settled it starts `join`
with the ordered results. Items and the join go through the same admission a `spawn_worker` call
takes (pre-flight, budget reservation from the conserved pool, `makeWorkerAgent`), carrying the
runtime-authored `WorkerSpawnContext.map` marker, so no manager turn is spent on them.

Every step publishes a `map` event. Item settlements are recorded but not queued, so the
manager is woken by the join's settlement, or by a `map` event when the map was refused or its
join could not run. Items and the join are keyed `map:<edge>#<expansion>:<index>` and
`map:<edge>#<expansion>:join`, where expansion is the source node's 1-based done-settle count. A
flow's restarted manager replays its source's committed settle, so the map re-expands under the
same keys: an item or join whose done settlement is on disk returns it without running.

#### Properties

##### edge

> `readonly` **edge**: `string`

Stable edge identity carried on every `map` event.

##### from

> `readonly` **from**: `string`

The source, by profile name.

##### pointer

> `readonly` **pointer**: `string`

RFC 6901 JSON pointer into the source's settled result.

##### item

> `readonly` **item**: \{ `profile`: `AgentProfile`; \} \| \{ `graph`: `unknown`; \}

What runs per item: a profile (pinned by the run's authority), or a graph started through the
 `run_graph` path.

##### join

> `readonly` **join**: `AgentProfile`

The node that receives `{ map, source, items, results, failures }`.

##### maxItems

> `readonly` **maxItems**: `number`

##### concurrency

> `readonly` **concurrency**: `number`

##### onItemFailure

> `readonly` **onItemFailure**: [`MapItemFailurePolicy`](runtime.md#mapitemfailurepolicy)

`'all-or-refuse'`: after a failed item no further item starts, running items settle, and the
 join is refused with the failures listed. `'settled-subset'`: every item runs and the join
 receives the delivered results with the failures beside them. An item fails when it settles
 down, when its deliverable check rejects it, when it delivers nothing, or when its spawn is
 refused.

##### itemBudget?

> `readonly` `optional` **itemBudget?**: `Readonly`\<`Record`\<`string`, `unknown`\>\>

Each item's budget, merged over the per-worker default as `spawn_worker`'s `budget` is.

##### joinBudget?

> `readonly` `optional` **joinBudget?**: `Readonly`\<`Record`\<`string`, `unknown`\>\>

The join's budget, merged the same way.

***

### DownMessageAuthorizationInput

Detached continuation bytes and exact worker identity presented to product authorization before
Runtime records or delivers a steer/answer.

#### Properties

##### kind

> `readonly` **kind**: `"steer"` \| `"answer"`

##### workerId

> `readonly` **workerId**: `string`

##### workerIdentity

> `readonly` **workerIdentity**: [`NodeExecutionIdentity`](runtime.md#nodeexecutionidentity)

##### instruction

> `readonly` **instruction**: `string`

##### interrupt

> `readonly` **interrupt**: `boolean`

##### questionId?

> `readonly` `optional` **questionId?**: `string`

***

### AuthorizedDownMessage

Product-authorized continuation bytes. Returning a narrowed instruction replaces the proposed
bytes; throwing refuses delivery.

#### Properties

##### instruction

> `readonly` **instruction**: `string`

***

### RuntimeDecisionEvidenceRef

#### Properties

##### source

> **source**: `string`

##### id

> **id**: `string`

##### detail?

> `optional` **detail?**: `string`

##### metadata?

> `optional` **metadata?**: `Record`\<`string`, `unknown`\>

***

### RuntimeDecisionPoint

#### Properties

##### id

> **id**: `string`

##### pursuitId?

> `optional` **pursuitId?**: `string`

Stable identity for the long-lived objective. One pursuit may contain many runs.

##### runId

> **runId**: `string`

##### scenarioId?

> `optional` **scenarioId?**: `string`

##### stepIndex

> **stepIndex**: `number`

##### kind

> **kind**: [`RuntimeDecisionKind`](#runtimedecisionkind)

##### candidateActions

> **candidateActions**: `string`[]

##### context?

> `optional` **context?**: `string`

##### evidence

> **evidence**: [`RuntimeDecisionEvidenceRef`](#runtimedecisionevidenceref)[]

##### metadata?

> `optional` **metadata?**: `Record`\<`string`, `unknown`\>

***

### CoordinationHttpAudit

#### Properties

##### runId

> `readonly` **runId**: `string`

##### actorId

> `readonly` **actorId**: `string`

##### outcome

> `readonly` **outcome**: `"completed"` \| `"rejected"` \| `"accepted"` \| `"completed-after-deadline"`

##### status

> `readonly` **status**: `number`

##### action?

> `readonly` `optional` **action?**: `string`

##### reason?

> `readonly` `optional` **reason?**: [`CoordinationRejectReason`](#coordinationrejectreason)

Why a `rejected` request was refused.

***

### CoordinationAuthentication

#### Properties

##### ttlMs?

> `readonly` `optional` **ttlMs?**: `number`

Credential lease duration; omission uses the public Sandbox execution-lifetime owner.

##### signingKeys?

> `readonly` `optional` **signingKeys?**: `object`

Caller-owned secret keys. Keep prior keys to verify unexpired credentials after restart.

###### activeKeyId

> `readonly` **activeKeyId**: `string`

###### keys

> `readonly` **keys**: `Readonly`\<`Record`\<`string`, `string`\>\>

***

### CoordinationPublicAddress

#### Properties

##### host

> `readonly` **host**: `string`

##### port

> `readonly` **port**: `number`

##### runId

> `readonly` **runId**: `string`

##### actorId

> `readonly` **actorId**: `string`

##### signal

> `readonly` **signal**: `AbortSignal`

Listener lifetime: aborts on close, failed setup, manager cancellation, or deadline.

***

### CoordinationReadAccess

Runtime-only read capability delivered to an operator client, never to the canonical profile.

#### Extended by

- [`CoordinationControlAccess`](runtime.md#coordinationcontrolaccess)

#### Properties

##### url

> `readonly` **url**: `string`

##### headers

> `readonly` **headers**: `Readonly`\<`Record`\<`string`, `string`\>\>

***

### CoordinationTransportOptions

#### Extends

- `CoordinationHttpOptions`

#### Properties

##### maxRequestBytes?

> `readonly` `optional` **maxRequestBytes?**: `number`

###### Inherited from

`CoordinationHttpOptions.maxRequestBytes`

##### requestTimeoutMs?

> `readonly` `optional` **requestTimeoutMs?**: `number`

###### Inherited from

`CoordinationHttpOptions.requestTimeoutMs`

##### maxConcurrentRequests?

> `readonly` `optional` **maxConcurrentRequests?**: `number`

###### Inherited from

`CoordinationHttpOptions.maxConcurrentRequests`

##### requestsPerMinute?

> `readonly` `optional` **requestsPerMinute?**: `number`

###### Inherited from

`CoordinationHttpOptions.requestsPerMinute`

##### allowedOrigins?

> `readonly` `optional` **allowedOrigins?**: readonly `string`[]

Browser origins are refused unless explicitly listed.

###### Inherited from

`CoordinationHttpOptions.allowedOrigins`

##### onAudit?

> `readonly` `optional` **onAudit?**: (`event`) => `void` \| `Promise`\<`void`\>

Audit fields exclude credentials, request bodies, and arbitrary error strings.

###### Parameters

###### event

[`CoordinationHttpAudit`](#coordinationhttpaudit)

###### Returns

`void` \| `Promise`\<`void`\>

###### Inherited from

`CoordinationHttpOptions.onAudit`

##### onReadReady?

> `readonly` `optional` **onReadReady?**: (`access`) => `void` \| `Promise`\<`void`\>

Publish the read capability before dispatch, so a remote client can observe the first worker.

###### Parameters

###### access

[`CoordinationReadAccess`](#coordinationreadaccess) & `object`

###### Returns

`void` \| `Promise`\<`void`\>

##### onControlReady?

> `readonly` `optional` **onControlReady?**: (`access`) => `void` \| `Promise`\<`void`\>

###### Parameters

###### access

[`CoordinationControlAccess`](runtime.md#coordinationcontrolaccess)

###### Returns

`void` \| `Promise`\<`void`\>

##### host?

> `readonly` `optional` **host?**: `string`

##### port?

> `readonly` `optional` **port?**: `number`

##### authentication?

> `readonly` `optional` **authentication?**: `true` \| [`CoordinationAuthentication`](#coordinationauthentication)

Required for remote binds. Each server mints a distinct run/actor credential.

##### publicUrl?

> `readonly` `optional` **publicUrl?**: `string` \| ((`address`) => `string` \| `Promise`\<`string`\>)

Caller-owned reachable endpoint or mapping, awaited before dispatch. Runtime creates no tunnel.

***

### RunParkingPolicy

Release a durable coordinator after it has only waited this long. The caller's keeper owns wakeup.

#### Properties

##### afterMs?

> `readonly` `optional` **afterMs?**: `number`

Milliseconds of idle waiting before returning RunParkedError. Runtime owns the default idle threshold.

***

### RunParkingRecord

The durable handoff from a waiting coordinator to its existing keeper.

#### Extended by

- [`ParkedRun`](#parkedrun)

#### Properties

##### reason

> `readonly` **reason**: `"deadline"` \| `"seat-wait"` \| `"paused-root"`

##### since

> `readonly` **since**: `string`

##### wakeAt

> `readonly` **wakeAt**: `string`

***

### ParkedRun

The current parked root, read without loading its journal.

#### Extends

- [`RunParkingRecord`](#runparkingrecord)

#### Properties

##### reason

> `readonly` **reason**: `"deadline"` \| `"seat-wait"` \| `"paused-root"`

###### Inherited from

[`RunParkingRecord`](#runparkingrecord).[`reason`](#reason-5)

##### since

> `readonly` **since**: `string`

###### Inherited from

[`RunParkingRecord`](#runparkingrecord).[`since`](#since)

##### wakeAt

> `readonly` **wakeAt**: `string`

###### Inherited from

[`RunParkingRecord`](#runparkingrecord).[`wakeAt`](#wakeat)

##### runId

> `readonly` **runId**: `string`

***

### SeatSelectionInput

#### Properties

##### profile

> `readonly` **profile**: `AgentProfile`

##### nodeId

> `readonly` **nodeId**: `string`

##### stage

> `readonly` **stage**: [`SeatStage`](runtime.md#seatstage)

##### stageIndex

> `readonly` **stageIndex**: `number`

##### segmentIndex

> `readonly` **segmentIndex**: `number`

##### excludedSeatIds

> `readonly` **excludedSeatIds**: readonly `string`[]

##### previous?

> `readonly` `optional` **previous?**: `Pick`\<[`SeatSegment`](runtime.md#seatsegment), `"harness"` \| `"provider"` \| `"model"` \| `"seat"`\>

##### retainedEnvironmentId?

> `readonly` `optional` **retainedEnvironmentId?**: `string`

Last admitted environment that is not destroyed, terminal or retired. Check live capability before reuse.

##### requiresNativeTurnGrant

> `readonly` **requiresNativeTurnGrant**: `boolean`

This selection must grant a different credential on the retained native session. Never
 without `retainedEnvironmentId`: a seat with no environment to continue starts in a new one.

##### resumeSeatId?

> `readonly` `optional` **resumeSeatId?**: `string`

Rebind the exact prior seat after coordinator restart, never choose another implicitly.

***

### AuthorizedSpawn

The product-authorized result for one complete spawn request. Attribution is never accepted
from the manager itself; it enters only through this trusted callback.

#### Properties

##### profile

> `readonly` **profile**: `AgentProfile`

##### execution?

> `readonly` `optional` **execution?**: [`AgentExecutionRef`](runtime.md#agentexecutionref)

***

### AuthorizedSpawnContext

Exact trusted context after a manager-authored spawn has passed product authorization.

#### Properties

##### profile

> `readonly` **profile**: `AgentProfile`

##### parent

> `readonly` **parent**: `AgentProfile`

##### parentIdentity

> `readonly` **parentIdentity**: [`NodeExecutionIdentity`](runtime.md#nodeexecutionidentity)

##### execution

> `readonly` **execution**: [`NodeExecutionIdentity`](runtime.md#nodeexecutionidentity)

##### parentNodeId

> `readonly` **parentNodeId**: `string`

##### assignmentId

> `readonly` **assignmentId**: `string`

##### task

> `readonly` **task**: `unknown`

##### budget

> `readonly` **budget**: [`Budget`](runtime.md#budget-11)

##### label

> `readonly` **label**: `string`

##### key?

> `readonly` `optional` **key?**: `string`

##### depth

> `readonly` **depth**: `number`

***

### ManagerWakePolicy

How Runtime wakes a manager that ended its turn with work open.

#### Properties

##### heartbeatMs?

> `readonly` `optional` **heartbeatMs?**: `number`

Wake with no event after this long, so a waiting manager can reconsider. Default 15 min.

##### debounceMs?

> `readonly` `optional` **debounceMs?**: `number`

After the first event, wait this long for more and deliver them together. Default 2 s.

##### deadlineWarningMs?

> `readonly` `optional` **deadlineWarningMs?**: `number`

Wake once this long before the deadline and ask for the best result now. Default 15 min.

***

### WorkerSlots

A fleet-wide bound on concurrently working agents, with a queue for the spawns past it.

#### Properties

##### max

> `readonly` **max**: `number` \| `undefined`

The bound on working agents, or `undefined` when only the budget bounds concurrency.

##### working

> `readonly` **working**: `number`

Working agents that hold a slot now.

##### queued

> `readonly` **queued**: `number`

Spawns that hold a budget slice and wait for a slot.

## Type Aliases

### DerivationInputRole

> **DerivationInputRole** = `"uses"` \| `"excludes"` \| `"observes"`

Who may read a derivation's inputs: a transform that reads an input to USE it, to EXCLUDE what
 it names (a split reads held-out groups to keep them out), or to OBSERVE the world.

***

### DerivationState

> **DerivationState** = `"running"` \| `"done"` \| `"failed"` \| `"open"`

`running` is held by one fenced owner; `done` and `failed` are terminal and replayed; `open`
 was released (a transient or budget failure, or an abandoned claim) and is claimable again.

***

### PostgresListen

> **PostgresListen** = (`channel`, `onPayload`) => `Promise`\<() => `Promise`\<`void`\>\>

A dedicated Postgres connection's LISTEN: call `onPayload` for each NOTIFY on `channel`.
 Returns the UNLISTEN. Pooled connections cannot hold a LISTEN; the host passes its own.

#### Parameters

##### channel

`string`

##### onPayload

(`payload`) => `void`

#### Returns

`Promise`\<() => `Promise`\<`void`\>\>

***

### DerivationJson

> **DerivationJson** = `null` \| `boolean` \| `number` \| `string` \| readonly [`DerivationJson`](#derivationjson)[] \| \{\[`key`: `string`\]: [`DerivationJson`](#derivationjson); \}

JSON data as the ledger stores it.

***

### DerivationTransformKind

> **DerivationTransformKind** = `"code"` \| `"model"` \| `"agent"` \| `"observation"`

What a transform is. `code` and `agent` are deterministic up to their code and inputs, `model`
names the model it calls, and `observation` reads the world, so its params name the freshness
window it observed (`params.freshness`): the same window replays, a new one recomputes.

***

### DerivationRun

> **DerivationRun** = (`context`) => `Promise`\<[`DerivationRunResult`](#derivationrunresult)\>

#### Parameters

##### context

[`DerivationRunContext`](#derivationruncontext)

#### Returns

`Promise`\<[`DerivationRunResult`](#derivationrunresult)\>

***

### DerivationFailureKind

> **DerivationFailureKind** = `"transient"` \| `"input"` \| `"budget-refused"`

`transient` retries and never makes a key sticky; `input` is sticky: the same key fails the
 same way; `budget-refused` releases the key without computing it.

***

### DerivationOutcome

> **DerivationOutcome** = [`DerivationDone`](#derivationdone) \| [`DerivationFailed`](#derivationfailed) \| [`DerivationBudgetRefused`](#derivationbudgetrefused) \| [`DerivationPending`](#derivationpending)\<[`DerivationOutcome`](#derivationoutcome)\>

***

### DerivationClaimOutcome

> **DerivationClaimOutcome** = [`DerivationDone`](#derivationdone) \| [`DerivationFailed`](#derivationfailed) \| [`DerivationHeldClaim`](#derivationheldclaim) \| [`DerivationPending`](#derivationpending)\<[`DerivationClaimOutcome`](#derivationclaimoutcome)\>

***

### ObserverRecordKind

> **ObserverRecordKind** = `"event"` \| `"decision"`

***

### PursuitStatus

> **PursuitStatus** = `"running"` \| `"done"` \| `"down"`

One settled projection status, shared by runs and nodes. `down` is the journal's own word for a
failure (a settlement is journaled as `kind: 'down'`, cancellation included), so a consumer can
join run rows to node rows on `status` and read one failure population instead of two.

***

### PursuitCostProvenance

> **PursuitCostProvenance** = `"reported"` \| `"estimated"` \| `"partial"` \| `"unknown"`

Where a node's dollar figure came from. `reported` = a provider billed all of it; `estimated` =
a model catalog priced all of it; `partial` = a provider billed part and a catalog priced the
rest; `unknown` = some or all of it has no price yet, so `usd` is a floor and never the cost.

***

### NextPursuitVersion

> **NextPursuitVersion** = (`input`, `signal`) => `AgentProfileDiff` \| `Promise`\<`AgentProfileDiff`\>

Build the one change the next version applies to `best.profile`. Its `id` must be non-empty.

#### Parameters

##### input

[`NextPursuitVersionInput`](#nextpursuitversioninput)

##### signal

`AbortSignal`

#### Returns

`AgentProfileDiff` \| `Promise`\<`AgentProfileDiff`\>

***

### EnvironmentPresence

> **EnvironmentPresence** = \{ `state`: `"absent"`; \} \| \{ `state`: `"present"`; \} \| \{ `state`: `"unknown"`; `detail`: `string`; \}

What a direct read of one environment proved. `unknown` means the read did not decide.

***

### EnvironmentDeletion

> **EnvironmentDeletion** = \{ `state`: `"deleted"`; \} \| \{ `state`: `"absent"`; \} \| \{ `state`: `"unknown"`; `detail`: `string`; \}

What a delete of one environment the read found present proved.

***

### RunEvidence

> **RunEvidence** = `Awaited`\<`ReturnType`\<*typeof* [`runEvidence`](#runevidence-1)\>\>

Per node: `node` is its label, `message` its last assistant text after its final tool call.
 `truncated` is true when any text was cut or any node dropped to meet a cap.

***

### SpawnJournalReadRecord

> **SpawnJournalReadRecord** = \{ `kind`: `"begin"`; `root`: [`NodeId`](runtime.md#nodeid-7); `at`: `string`; \} \| \{ `kind`: `"event"`; `root`: [`NodeId`](runtime.md#nodeid-7); `event`: [`SpawnEvent`](runtime.md#spawnevent); \}

Physical groups expand to event records; the owning tree is preserved for every event.

***

### ContinuityMode

> **ContinuityMode** = `"fresh"` \| `"resume"`

How a spawn CONTINUES a node's prior work: `'fresh'` starts a brand-new session (the default,
 and the only pre-continuity behavior); `'resume'` re-attaches to the node's most recent
 SETTLED worker — a NEW live worker is spawned whose spawn context carries the prior worker's
 identity ([WorkerResumeContext](runtime.md#workerresumecontext)), and the executor seam owns the actual session
 re-attachment.

***

### QuestionEscalationOutcome

> **QuestionEscalationOutcome** = \{ `delivered`: `true`; `to`: `string`; \} \| \{ `delivered`: `false`; `reason`: `string`; \}

The result of handing a question this manager cannot answer to whatever is above it.

***

### EscalateQuestion

> **EscalateQuestion** = (`question`) => `Promise`\<[`QuestionEscalationOutcome`](#questionescalationoutcome)\> \| [`QuestionEscalationOutcome`](#questionescalationoutcome)

Where a question leaves this manager when `ask_parent` is called.

Absent means NO INBOX IS CONFIGURED above this manager: `ask_parent` then answers `no-parent`
instead of appearing to succeed. That distinction is the whole point of the seam — a manager that
escalates a blocking question and reads a bare receipt BLOCKS on an answer nothing is routing to
it, and a fail-closed stop policy then refuses to let it finish.

`no-parent` is not "the question vanished". It is still published on the bus and journaled, so an
external answerer watching the run — the coordination MCP's own `answer_question`, an operator
console, a product observer on `onCoordinationEvent` — can still decide it. What `no-parent` says
is that the RUNTIME will carry it nowhere by itself, so the manager must not sit and wait.

An implementation returns `{ delivered: true, to }` naming who holds the question now, or
`{ delivered: false, reason }`. A THROW is also a refusal: its message becomes the reason, so a
broken parent channel reads as an undelivered escalation, never as a delivered one.

#### Parameters

##### question

[`QuestionRecord`](runtime.md#questionrecord)

#### Returns

`Promise`\<[`QuestionEscalationOutcome`](#questionescalationoutcome)\> \| [`QuestionEscalationOutcome`](#questionescalationoutcome)

***

### RuntimeDecisionKind

> **RuntimeDecisionKind** = `"continue"` \| `"verify"` \| `"ask"` \| `"retry"` \| `"stop"` \| `"memory-write"` \| `"memory-read"` \| `"tool-select"` \| `"skill-select"` \| `"workflow-select"` \| `"surface-promote"` \| `string` & `object`

***

### CoordinationRejectReason

> **CoordinationRejectReason** = `"method-not-allowed"` \| `"unknown-path"` \| `"wrong-host"` \| `"origin-refused"` \| `"listener-closed"` \| `"scope-stopped"` \| `"credential-refused"` \| `"unsupported-content-type"` \| `"body-too-large"` \| `"malformed-request"` \| `"request-limit"` \| `"body-timeout"` \| `"action-timeout"`

Why the coordination boundary refused a request. The refusal's JSON-RPC error body names it, so
 an agent reads more than a bare status, and its audit event records it.

***

### DeadlineCheckIn

> **DeadlineCheckIn** = `false` \| \{ `idleMs?`: `number`; \}

What a steerable child's own time box does: a check-in, not a kill. At the child's deadline its
lead's scope delivers `DEADLINE_CHECK_IN_MESSAGE` to the child's inbox and keeps it
running; the child is stopped (reason `child deadline exceeded`) only once it then makes no
progress for `idleMs`. The run's own deadline, the budgets and cancellation still stop it at once.
`false` restores the hard kill at the time box. A child that exposes no inbox cannot be told,
so it is stopped at its time box as before.

Four of 42 directors
were killed at the 90-minute boxes their root set, three of them mid-turn, losing 27, 6 and 91
minutes since their last recorded page, and each successor spent 12 to 19 minutes re-reading
before its first page.

***

### RetainedPendingCause

> **RetainedPendingCause** = `"unobservable"` \| `"provider-contract"` \| `"request-rejected"` \| `"transport"` \| `"nested-recovery"`

Why a retained execution has no accepted terminal result. `unobservable` means it may have run
and nothing local can say, including a 4xx, not-found, or client deadline after admission, and
any plain `Error`. `provider-contract` is an answer the provider's contract forbids, or an event
bound to another run. `request-rejected` is a refusal before the request ran: schema, admission
4xx, admission capacity code, unsupported credential route, a session owned by another
execution, a create Sandbox proved made nothing, or a box that could not be provisioned for the
turn, including Sandbox's partial provision at 502. `transport` is any other HTTP 5xx, a socket
error, or a platform server error.
`nested-recovery` is stated by the thrower. Classification reads class, `code`, HTTP `status`,
and a Zod issue list, plus two untyped Sandbox refusal strings, never other message text. A
`RetainedRunProviderContractError` for `RETAINED_RESULT_READ_FAILED` or
`RETAINED_CONTROL_REF_READ_FAILED` is classified by what it wraps.

***

### RootStreamRecord

> **RootStreamRecord** = `object` & (\{ `event`: [`ExecutorProgressEvent`](runtime.md#executorprogressevent); \} \| \{ `dropped`: \{ `kind`: [`ExecutorProgressEvent`](runtime.md#executorprogressevent)\[`"kind"`\]; `reason`: `string`; \}; \})

One line of `root-stream.jsonl`.

#### Type Declaration

##### seq

> `readonly` **seq**: `number`

1-based position in the file, continuing across drive attempts and across processes.

##### at

> `readonly` **at**: `string`

ISO instant the line was appended, from the run's own clock.

##### attempt

> `readonly` **attempt**: `number`

The 1-based drive attempt of the root that produced it: a driver retry or re-prompt
 re-enters the harness and continues the same file with the next attempt number.

***

### SeatSelection

> **SeatSelection** = \{ `seat`: `string`; `backend`: `Extract`\<[`ExecutorConfig`](runtime.md#executorconfig), \{ `backend`: `"provider"`; \}\>; `nativeTurnGrant?`: `true`; \} \| \{ `resumeAt`: `string`; \}

#### Union Members

##### Type Literal

\{ `seat`: `string`; `backend`: `Extract`\<[`ExecutorConfig`](runtime.md#executorconfig), \{ `backend`: `"provider"`; \}\>; `nativeTurnGrant?`: `true`; \}

###### seat

> `readonly` **seat**: `string`

###### backend

> `readonly` **backend**: `Extract`\<[`ExecutorConfig`](runtime.md#executorconfig), \{ `backend`: `"provider"`; \}\>

###### nativeTurnGrant?

> `readonly` `optional` **nativeTurnGrant?**: `true`

Lab verified that this backend can grant the selected seat on an existing native session.

***

##### Type Literal

\{ `resumeAt`: `string`; \}

***

### SelectSeat

> **SelectSeat** = (`input`) => `Promise`\<[`SeatSelection`](#seatselection)\>

The caller owns account eligibility and credential resolution; Runtime owns the chain order.

#### Parameters

##### input

[`SeatSelectionInput`](#seatselectioninput)

#### Returns

`Promise`\<[`SeatSelection`](#seatselection)\>

***

### UseProfilePrimarySeat

> **UseProfilePrimarySeat** = (`profile`) => `boolean`

Whether the host should select the exact primary seat of a profile with no authored seat chain.

#### Parameters

##### profile

`Readonly`\<`AgentProfile`\>

#### Returns

`boolean`

***

### DriveHarnessOwnerContext

> **DriveHarnessOwnerContext** = `Omit`\<[`SupervisorNodeContext`](runtime.md#supervisornodecontext), `"nodeId"`\>

Trusted manager identity available before its external harness starts. A product uses this to
return one independently steerable harness session per recursive manager.

***

### ResolveDriveHarness

> **ResolveDriveHarness** = (`context`) => [`DriveHarness`](runtime.md#driveharness-2)

Resolve an external harness for one exact Runtime-owned manager identity.

#### Parameters

##### context

[`DriveHarnessOwnerContext`](#driveharnessownercontext)

#### Returns

[`DriveHarness`](runtime.md#driveharness-2)

***

### ToolLoopCompactionOptions

> **ToolLoopCompactionOptions** = `Omit`\<[`ToolLoopCompaction`](runtime.md#toolloopcompaction), `"distill"`\> & `object`

Public supervisor-facing compaction config: same knobs as the primitive, but `distill` is optional
 because the supervisor has a default digest that combines a brain note with live worker state.

#### Type Declaration

##### distill?

> `readonly` `optional` **distill?**: [`ToolLoopCompaction`](runtime.md#toolloopcompaction)\[`"distill"`\]

## Variables

### RUN\_FORK\_CORRELATION\_KEYS

> `const` **RUN\_FORK\_CORRELATION\_KEYS**: readonly \[`"forkParentRunId"`, `"forkParentSettleDigest"`, `"forkProfileDiffId"`, `"lineageRootRunId"`\]

The `execution.correlation` keys a fork records on its root. Runtime writes them; a caller that
supplies one is refused. `lineageRootRunId` is the first run of the chain of parents, so the
spend of every version of one lineage groups under one id.

## Functions

### handleChatTurn()

> **handleChatTurn**(`input`): [`ChatTurnResult`](#chatturnresult)

Run one chat turn. Returns immediately with a `ReadableStream` body;
execution starts while the stream is constructed. Backend
failures surface as `error` + `session.run.failed` events.

#### Parameters

##### input

[`RunChatTurnInput`](#runchatturninput)

#### Returns

[`ChatTurnResult`](#chatturnresult)

***

### createSqliteDerivationStore()

> **createSqliteDerivationStore**(`db`, `options?`): `Promise`\<[`DerivationStore`](#derivationstore)\>

A derivation store in SQLite over the caller's adapter (`node:sqlite`, libSQL, D1). Waiters in
 other processes poll; waiters in this process are woken by the ledger.

#### Parameters

##### db

[`SqlAdapter`](durable/derivations.md#sqladapter)

##### options?

[`SqlDerivationStoreOptions`](#sqlderivationstoreoptions) = `{}`

#### Returns

`Promise`\<[`DerivationStore`](#derivationstore)\>

***

### createPostgresDerivationStore()

> **createPostgresDerivationStore**(`db`, `options?`): `Promise`\<[`DerivationStore`](#derivationstore)\>

A derivation store in Postgres over the caller's adapter. The adapter takes `?` placeholders
like every Runtime `SqlAdapter`; the host maps them to its driver's form. Every publish, failure
and release sends `NOTIFY <prefix>_derived` with the key, which `listen` delivers to waiters.

#### Parameters

##### db

[`SqlAdapter`](durable/derivations.md#sqladapter)

##### options?

[`PostgresDerivationStoreOptions`](#postgresderivationstoreoptions) = `{}`

#### Returns

`Promise`\<[`DerivationStore`](#derivationstore)\>

***

### derivationKey()

> **derivationKey**(`request`): `string`

The key of a derivation: a content address over its transform, sorted inputs and params.

#### Parameters

##### request

[`DerivationRequest`](#derivationrequest)

#### Returns

`string`

***

### openDerivationLedger()

> **openDerivationLedger**(`options`): [`DerivationLedger`](#derivationledger)

Open a content-addressed derivation ledger. `derive(request, run)` returns the published
result of the same transform over the same inputs and params if any process ever published it,
and otherwise computes it once: one holder at a time owns a key under a fence, keeps it alive
with heartbeats, and publishes only by compare-and-set on that fence, so a holder that stalled
past its lease and was taken over cannot publish. Outputs become visible only with the publish.

#### Parameters

##### options

[`DerivationLedgerOptions`](#derivationledgeroptions)

#### Returns

[`DerivationLedger`](#derivationledger)

***

### deriveExecutionId()

> **deriveExecutionId**(`input`): `string`

Derive a stable execution id from the run identity.
The same `(projectId, sessionId, turnIndex)` tuple yields the same id.

Use the result as both `PromptOptions.executionId` and
`PromptOptions.turnId` on the first dispatch.
The execution id addresses the server-side execution for reconnect and
replay; the turn id makes a repeated dispatch idempotent.
An execution id alone does not make a repeated POST idempotent.

Format is readable, not hashed: operators grepping orchestrator logs
for `gtm-agent:thread-abc:3` find the run without translating an
opaque id. Components are URL-encoded so delimiters inside caller ids
cannot collapse distinct tuples. The final id is limited to the
orchestrator replay route's 256-byte maximum. Execution ids are not a
secrecy boundary.

Wire integration:
  - Initial dispatch: pass the result as `executionId` and `turnId`.
  - Stream replay: pass it as `executionId` with `lastEventId`.

#### Parameters

##### input

###### projectId

`string`

###### sessionId

`string`

###### turnIndex

`number`

#### Returns

`string`

#### Throws

`TypeError` when either string id is blank.

#### Throws

`RangeError` when `turnIndex` is invalid or the result exceeds 256 bytes.

***

### observerRecordDigest()

> **observerRecordDigest**(`record`): `string`

Compute the canonical SHA-256 digest for an unsigned observer record.

#### Parameters

##### record

`Omit`\<[`ObserverRecord`](#observerrecord), `"digest"`\>

#### Returns

`string`

***

### pursuitRunTotals()

> **pursuitRunTotals**(`pursuit`, `runId`): `Pick`\<[`PursuitRunProjection`](#pursuitrunprojection), `"totals"` \| `"spendGaps"`\> \| `undefined`

What a run used over all its attempts, or `undefined` when the projection has no such run. Pass
the root's `runId`. A failed run that was retried, or a settled one that was reopened, has one
row per attempt, and each row holds only the work that attempt started. The other rows are nested
drivers' trees. They restate parts of the root's rows, so do not add them.

#### Parameters

##### pursuit

`Pick`\<[`PursuitProjection`](#pursuitprojection), `"runs"`\>

##### runId

`string`

#### Returns

`Pick`\<[`PursuitRunProjection`](#pursuitrunprojection), `"totals"` \| `"spendGaps"`\> \| `undefined`

***

### projectPursuit()

> **projectPursuit**(`records`): [`PursuitProjection`](#pursuitprojection)

Fold one append-only execution journal into a deterministic operator projection.

This is intentionally a READ model, not another state machine: it does not own
execution, cannot steer agents, and can be rebuilt from the journal at any time.
Projection verifies the complete hash chain first, so an operator view can never
silently render a mutated or reordered observer history as trustworthy state.

Topology comes only from Runtime's canonical `agent.spawn` facts. Terminal node
state comes only from `agent.child`; concrete run state comes only from the root
`agent.run` lifecycle emitted by `supervisePursuit`, one row per attempt. Node identity is
scoped to the concrete Runtime run so independent trees may both contain `root:s0` without
aliasing, and a node belongs to the attempt that spawned it.

Usage, cost and timing are reported at the class the runtime measured them at. A missing
class stays ABSENT and the run names the node in `spendGaps`; nothing here converts an
unmeasured channel into a zero, because a fabricated zero is indistinguishable from free work.

#### Parameters

##### records

readonly [`ObserverRecord`](#observerrecord)[]

#### Returns

[`PursuitProjection`](#pursuitprojection)

***

### assertPursuitVersions()

> **assertPursuitVersions**(`versions`): `asserts versions is PursuitVersions`

Validate a `versions` option before any compute. The same check runs inside `supervisePursuit`;
a caller that records the option as data can run it at preflight.

#### Parameters

##### versions

`unknown`

#### Returns

`asserts versions is PursuitVersions`

***

### reconcileUnconfirmedTeardowns()

> **reconcileUnconfirmedTeardowns**(`runDir`, `port`): `Promise`\<[`UnconfirmedTeardownReconcile`](#unconfirmedteardownreconcile)\>

Finish unconfirmed teardowns named by a settled run's `result.json`.

#### Parameters

##### runDir

`string`

##### port

[`UnconfirmedEnvironmentPort`](#unconfirmedenvironmentport)

#### Returns

`Promise`\<[`UnconfirmedTeardownReconcile`](#unconfirmedteardownreconcile)\>

***

### withdrawRunCancel()

> **withdrawRunCancel**(`runDir`, `operationId`, `options`): `Promise`\<[`RunCancelWithdrawal`](#runcancelwithdrawal)\>

**`Stable`**

Withdraw the pending run cancel `operationId`, so the run's next start continues it.

Refuses while a supervisor may hold the run (`RunDirectoryLockedError`), when another cancel or none
is pending, once any supervisor answered the request, and for a settled run, which `reopen`
continues. The request is kept beside the withdrawal under `cancellations/withdrawn/`. Calling
again after a crash finishes the withdrawal; calling again after it finished returns it.

#### Parameters

##### runDir

`string`

##### operationId

`string`

##### options

###### operator

`string`

###### reason

`string`

###### now?

() => `number`

#### Returns

`Promise`\<[`RunCancelWithdrawal`](#runcancelwithdrawal)\>

***

### runEvidence()

> **runEvidence**(`runDir`, `bounds?`): `Promise`\<\{ `nodes`: `object`[]; `truncated`: `boolean`; \}\>

What each node of a run did, from the directory `superviseGraphPursuit` wrote: outcome and tokens
from the observer journal, settled output from `blobs/`, tool calls and the final message from
`streams/`. Over `totalChars` every cap halves, then the earliest nodes drop; size never throws.
Tokens use the canonical node projection: settled descendant work plus the node's own
inference. Missing accounting stays absent; an incomplete subtotal carries `tokensKnown: false`.
Nested node totals overlap; use `pursuitRunTotals` for run-wide accounting.

#### Parameters

##### runDir

`string`

##### bounds?

[`RunEvidenceBounds`](#runevidencebounds) = `{}`

#### Returns

`Promise`\<\{ `nodes`: `object`[]; `truncated`: `boolean`; \}\>

***

### acquireRunDirectoryLock()

> **acquireRunDirectoryLock**(`runDir`, `runId`, `now?`): `Promise`\<[`RunDirectoryLock`](#rundirectorylock)\>

Take `runDir/supervise.lock`, or refuse.

The file is published with its full content or not at all, so a contender never reads a
half-written holder. A lock whose holder is proved dead (its pid no longer exists, the pid now
belongs to a process with a different start token, or the host rebooted) is stale and is removed
under the mutation guard; a holder that is alive or cannot be proved dead refuses. An empty file
names no holder and is reclaimed. A file with unreadable content is left in place and refused:
reclaiming it could evict a live holder written by something other than this module.

#### Parameters

##### runDir

`string`

##### runId

`string`

##### now?

() => `number`

#### Returns

`Promise`\<[`RunDirectoryLock`](#rundirectorylock)\>

***

### readRunDirectoryLock()

> **readRunDirectoryLock**(`runDir`): `Promise`\<[`RunDirectoryLockHolder`](#rundirectorylockholder) \| `undefined`\>

Read the holder a lock file names, or `undefined` when no lock file names one.

#### Parameters

##### runDir

`string`

#### Returns

`Promise`\<[`RunDirectoryLockHolder`](#rundirectorylockholder) \| `undefined`\>

***

### runDirectoryHolderIsLive()

> **runDirectoryHolderIsLive**(`runDir`): `Promise`\<[`RunDirectoryHolderLiveness`](#rundirectoryholderliveness)\>

Whether a run directory is still held by the live process that took its lock.

The same rule `acquireRunDirectoryLock` applies to decide whether a lock is stale, exposed so a
caller — a supervisor picking up an abandoned directory, an operator tool listing runs — asks
the question instead of hand-rolling `process.kill(pid, 0)`. A bare signal probe cannot tell a
live holder from an unrelated process that later took the same pid, which is the failure this
lock's start token exists to prevent.

The answer is ADVISORY: it is read outside the mutation guard `acquireRunDirectoryLock` holds,
so a `false` can be stale by the time the caller acts on it and a concurrent acquire can take
the directory in between. Reporting and listing are what this is for. A caller that intends to
TAKE the directory calls `acquireRunDirectoryLock`, which evaluates the same rule under the
guard and refuses atomically.

#### Parameters

##### runDir

`string`

#### Returns

`Promise`\<[`RunDirectoryHolderLiveness`](#rundirectoryholderliveness)\>

***

### readRunState()

> **readRunState**(`runDir`): `Promise`\<[`RunState`](#runstate) \| `undefined`\>

Compose maintained record readers. Terminal settlement outranks cancellation and parking;
a request remains cancelling until settlement. An unheld run with evidence is down.
No Runtime evidence (including a missing or empty directory) returns undefined. Reads are
advisory snapshots across independently published files, not a transaction or a resume gate.

#### Parameters

##### runDir

`string`

#### Returns

`Promise`\<[`RunState`](#runstate) \| `undefined`\>

***

### durableRunToolSpans()

> **durableRunToolSpans**(`runDir`): `Promise`\<readonly `ToolSpan`[]\>

Read the retained supervision trace from its run directory. The root and each worker are named
by node id. Spans carry the worker label and profile digest recorded for that node. Worker
trace blobs retain the provider's structured trace when available. Stored
graph workers can instead record tool progress in their own durable node streams. Their
committed provider archives supply exact tool status and times when the call identity matches.

A node whose trace blob is missing throws `ValidationError`; a node with no captured trace adds
nothing.

#### Parameters

##### runDir

`string`

#### Returns

`Promise`\<readonly `ToolSpan`[]\>

***

### readSettleRecord()

> **readSettleRecord**(`runDir`, `options?`): `Promise`\<[`SupervisedResult`](runtime.md#supervisedresult)\<`unknown`\> \| `undefined`\>

Read the settle record a run directory holds, or `undefined` when it holds none. A file that
is present but is not a settle record is corruption and fails loud. `usage` annotates legacy
results by replay without changing their sealed fields; recorded usage always wins.

`recount` sums the run's journal again and answers with that spend in place of the sealed one.
Use it for a record written before 7.0.0: its `spentTotal` can hold the whole budget (tokens,
dollars and iterations) of a worker that never settled, or that was still held, as if it were
used, and nothing in the record says so. The file is not changed.

Both compare the journal with the record. When the journal was cut or damaged after the run
settled, the count is a floor: `tokensKnown` and `usdKnown` are false and `spendGaps` names each
node that is gone, or the root when turns are. When only dollars are gone, only `usdKnown` is
false. A record without `spentSplit` whose total was already a floor cannot show a lost root
turn.

#### Parameters

##### runDir

`string`

##### options?

###### usage?

`boolean`

###### recount?

`boolean`

###### requestedProfile?

`AgentProfile`

#### Returns

`Promise`\<[`SupervisedResult`](runtime.md#supervisedresult)\<`unknown`\> \| `undefined`\>

***

### readFailureRecord()

> **readFailureRecord**(`runDir`): `Promise`\<[`DurableFailureRecord`](#durablefailurerecord) \| `undefined`\>

Read the most recent failure record, or `undefined` when the directory holds none.

#### Parameters

##### runDir

`string`

#### Returns

`Promise`\<[`DurableFailureRecord`](#durablefailurerecord) \| `undefined`\>

***

### readSpawnJournal()

> **readSpawnJournal**(`runDir`, `options?`): `Promise`\<[`SpawnJournalReadResult`](#spawnjournalreadresult)\>

Read a fixed journal prefix, with historical envelopes and framing owned by Runtime.
Missing journals return an empty page. Malformed committed records fail by default; incomplete final
writes remain unread for the next call. Cursors detect replacement, truncation and edits at
their sampled opening/boundary; they are not integrity proofs against arbitrary file edits.

#### Parameters

##### runDir

`string`

##### options?

[`SpawnJournalReadOptions`](#spawnjournalreadoptions) = `{}`

#### Returns

`Promise`\<[`SpawnJournalReadResult`](#spawnjournalreadresult)\>

***

### supervisePursuit()

> **supervisePursuit**(`profile`, `task`, `opts`): `Promise`\<[`SupervisedPursuitResult`](#supervisedpursuitresult)\<\{ `kind`: `"no-winner"`; `tree`: [`TreeView`](runtime.md#treeview); `downCount`: `number`; `spentTotal`: [`Spend`](runtime.md#spend-1); `dollarLimit?`: `string`; `usage?`: [`SettledUsage`](runtime.md#settledusage-1); `rootStream?`: [`RootStreamReceipt`](runtime.md#rootstreamreceipt); `rootHarnessTranscript?`: [`HarnessTranscriptEvidence`](runtime.md#harnesstranscriptevidence); `continuation?`: [`DriverContinuationRecord`](runtime.md#drivercontinuationrecord); `execution?`: [`AgentExecutionRef`](runtime.md#agentexecutionref); `providerModel?`: [`ProviderModelExecutionEvidence`](runtime.md#providermodelexecutionevidence); `teardownUnconfirmed?`: readonly [`UnconfirmedTeardown`](runtime.md#unconfirmedteardown)[]; `secretsLeft?`: readonly [`LeftoverSecret`](runtime.md#leftoversecret)[]; `seatWaits?`: readonly `object`[]; `leakedReservations?`: readonly [`LeakedReservation`](runtime.md#leakedreservation)[]; `spendGaps?`: readonly [`SpendGap`](runtime.md#spendgap)[]; `fleetYield`: [`FleetYield`](runtime.md#fleetyield); `spentSplit?`: \{ `root`: [`Spend`](runtime.md#spend-1); `children`: [`Spend`](runtime.md#spend-1); \}; `error?`: `undefined`; `finalCheckError?`: [`NoWinnerError`](runtime.md#nowinnererror); `reason`: `"deadline"` \| `"stopped"` \| `"aborted"` \| `"budget-exhausted"` \| `"all-children-down"` \| `"no-children-spawned"` \| `"no-result-selected"`; `rootProviderModel`: [`ProviderModelExecutionEvidence`](runtime.md#providermodelexecutionevidence); \} \| \{ `kind`: `"no-winner"`; `tree`: [`TreeView`](runtime.md#treeview); `downCount`: `number`; `spentTotal`: [`Spend`](runtime.md#spend-1); `dollarLimit?`: `string`; `usage?`: [`SettledUsage`](runtime.md#settledusage-1); `rootStream?`: [`RootStreamReceipt`](runtime.md#rootstreamreceipt); `rootHarnessTranscript?`: [`HarnessTranscriptEvidence`](runtime.md#harnesstranscriptevidence); `continuation?`: [`DriverContinuationRecord`](runtime.md#drivercontinuationrecord); `execution?`: [`AgentExecutionRef`](runtime.md#agentexecutionref); `providerModel?`: [`ProviderModelExecutionEvidence`](runtime.md#providermodelexecutionevidence); `teardownUnconfirmed?`: readonly [`UnconfirmedTeardown`](runtime.md#unconfirmedteardown)[]; `secretsLeft?`: readonly [`LeftoverSecret`](runtime.md#leftoversecret)[]; `seatWaits?`: readonly `object`[]; `leakedReservations?`: readonly [`LeakedReservation`](runtime.md#leakedreservation)[]; `spendGaps?`: readonly [`SpendGap`](runtime.md#spendgap)[]; `fleetYield`: [`FleetYield`](runtime.md#fleetyield); `spentSplit?`: \{ `root`: [`Spend`](runtime.md#spend-1); `children`: [`Spend`](runtime.md#spend-1); \}; `error?`: `undefined`; `finalCheckError?`: [`NoWinnerError`](runtime.md#nowinnererror); `reason`: `"cancelled"`; `source`: `string`; `cancellationReason`: `string`; `operationId?`: `string`; `operator?`: `string`; `rootProviderModel`: [`ProviderModelExecutionEvidence`](runtime.md#providermodelexecutionevidence); \} \| \{ `kind`: `"no-winner"`; `reason`: `"driver-failed"`; `tree`: [`TreeView`](runtime.md#treeview); `downCount`: `number`; `spentTotal`: [`Spend`](runtime.md#spend-1); `dollarLimit?`: `string`; `usage?`: [`SettledUsage`](runtime.md#settledusage-1); `rootStream?`: [`RootStreamReceipt`](runtime.md#rootstreamreceipt); `rootHarnessTranscript?`: [`HarnessTranscriptEvidence`](runtime.md#harnesstranscriptevidence); `continuation?`: [`DriverContinuationRecord`](runtime.md#drivercontinuationrecord); `execution?`: [`AgentExecutionRef`](runtime.md#agentexecutionref); `providerModel?`: [`ProviderModelExecutionEvidence`](runtime.md#providermodelexecutionevidence); `teardownUnconfirmed?`: readonly [`UnconfirmedTeardown`](runtime.md#unconfirmedteardown)[]; `secretsLeft?`: readonly [`LeftoverSecret`](runtime.md#leftoversecret)[]; `seatWaits?`: readonly `object`[]; `leakedReservations?`: readonly [`LeakedReservation`](runtime.md#leakedreservation)[]; `spendGaps?`: readonly [`SpendGap`](runtime.md#spendgap)[]; `fleetYield`: [`FleetYield`](runtime.md#fleetyield); `spentSplit?`: \{ `root`: [`Spend`](runtime.md#spend-1); `children`: [`Spend`](runtime.md#spend-1); \}; `error`: [`NoWinnerError`](runtime.md#nowinnererror); `rootProviderModel`: [`ProviderModelExecutionEvidence`](runtime.md#providermodelexecutionevidence); \} \| \{ `kind`: `"winner"`; `out`: `unknown`; `outRef`: `string`; `resultAfterDeadline?`: `string`; `verdict?`: `DefaultVerdict`; `tree`: [`TreeView`](runtime.md#treeview); `spentTotal`: [`Spend`](runtime.md#spend-1); `dollarLimit?`: `string`; `usage?`: [`SettledUsage`](runtime.md#settledusage-1); `rootStream?`: [`RootStreamReceipt`](runtime.md#rootstreamreceipt); `rootHarnessTranscript?`: [`HarnessTranscriptEvidence`](runtime.md#harnesstranscriptevidence); `continuation?`: [`DriverContinuationRecord`](runtime.md#drivercontinuationrecord); `execution?`: [`AgentExecutionRef`](runtime.md#agentexecutionref); `providerModel?`: [`ProviderModelExecutionEvidence`](runtime.md#providermodelexecutionevidence); `teardownUnconfirmed?`: readonly [`UnconfirmedTeardown`](runtime.md#unconfirmedteardown)[]; `secretsLeft?`: readonly [`LeftoverSecret`](runtime.md#leftoversecret)[]; `spendGaps?`: readonly [`SpendGap`](runtime.md#spendgap)[]; `fleetYield`: [`FleetYield`](runtime.md#fleetyield); `spentSplit?`: \{ `root`: [`Spend`](runtime.md#spend-1); `children`: [`Spend`](runtime.md#spend-1); \}; `spentBreakdown?`: \{ `driverInference`: [`Spend`](runtime.md#spend-1); `childWork`: [`Spend`](runtime.md#spend-1); \}; `rootProviderModel`: [`ProviderModelExecutionEvidence`](runtime.md#providermodelexecutionevidence); \}\>\>

Execute `supervise()` with a durable observer and return its verified pursuit projection.
Each `runDir` owns its lock and journals; Intelligence joins directories by `pursuitId`.
Agents never receive the observer path or projection.

`result.json` seals a segment and refuses re-entry before compute unless an explicit `reopen`
continues it from the workspace settlement kept; `failure.json` records
the latest throw and permits a corrected retry. Both pursuit entrypoints use the same
directory lifecycle below. A competing process is refused with the lock holder's identity;
an abandoned `supervise.lock.guard` requires confirmation of inactivity before removal.

#### Parameters

##### profile

`AgentProfile`

##### task

`unknown`

##### opts

[`SupervisePursuitOptions`](#supervisepursuitoptions)

#### Returns

`Promise`\<[`SupervisedPursuitResult`](#supervisedpursuitresult)\<\{ `kind`: `"no-winner"`; `tree`: [`TreeView`](runtime.md#treeview); `downCount`: `number`; `spentTotal`: [`Spend`](runtime.md#spend-1); `dollarLimit?`: `string`; `usage?`: [`SettledUsage`](runtime.md#settledusage-1); `rootStream?`: [`RootStreamReceipt`](runtime.md#rootstreamreceipt); `rootHarnessTranscript?`: [`HarnessTranscriptEvidence`](runtime.md#harnesstranscriptevidence); `continuation?`: [`DriverContinuationRecord`](runtime.md#drivercontinuationrecord); `execution?`: [`AgentExecutionRef`](runtime.md#agentexecutionref); `providerModel?`: [`ProviderModelExecutionEvidence`](runtime.md#providermodelexecutionevidence); `teardownUnconfirmed?`: readonly [`UnconfirmedTeardown`](runtime.md#unconfirmedteardown)[]; `secretsLeft?`: readonly [`LeftoverSecret`](runtime.md#leftoversecret)[]; `seatWaits?`: readonly `object`[]; `leakedReservations?`: readonly [`LeakedReservation`](runtime.md#leakedreservation)[]; `spendGaps?`: readonly [`SpendGap`](runtime.md#spendgap)[]; `fleetYield`: [`FleetYield`](runtime.md#fleetyield); `spentSplit?`: \{ `root`: [`Spend`](runtime.md#spend-1); `children`: [`Spend`](runtime.md#spend-1); \}; `error?`: `undefined`; `finalCheckError?`: [`NoWinnerError`](runtime.md#nowinnererror); `reason`: `"deadline"` \| `"stopped"` \| `"aborted"` \| `"budget-exhausted"` \| `"all-children-down"` \| `"no-children-spawned"` \| `"no-result-selected"`; `rootProviderModel`: [`ProviderModelExecutionEvidence`](runtime.md#providermodelexecutionevidence); \} \| \{ `kind`: `"no-winner"`; `tree`: [`TreeView`](runtime.md#treeview); `downCount`: `number`; `spentTotal`: [`Spend`](runtime.md#spend-1); `dollarLimit?`: `string`; `usage?`: [`SettledUsage`](runtime.md#settledusage-1); `rootStream?`: [`RootStreamReceipt`](runtime.md#rootstreamreceipt); `rootHarnessTranscript?`: [`HarnessTranscriptEvidence`](runtime.md#harnesstranscriptevidence); `continuation?`: [`DriverContinuationRecord`](runtime.md#drivercontinuationrecord); `execution?`: [`AgentExecutionRef`](runtime.md#agentexecutionref); `providerModel?`: [`ProviderModelExecutionEvidence`](runtime.md#providermodelexecutionevidence); `teardownUnconfirmed?`: readonly [`UnconfirmedTeardown`](runtime.md#unconfirmedteardown)[]; `secretsLeft?`: readonly [`LeftoverSecret`](runtime.md#leftoversecret)[]; `seatWaits?`: readonly `object`[]; `leakedReservations?`: readonly [`LeakedReservation`](runtime.md#leakedreservation)[]; `spendGaps?`: readonly [`SpendGap`](runtime.md#spendgap)[]; `fleetYield`: [`FleetYield`](runtime.md#fleetyield); `spentSplit?`: \{ `root`: [`Spend`](runtime.md#spend-1); `children`: [`Spend`](runtime.md#spend-1); \}; `error?`: `undefined`; `finalCheckError?`: [`NoWinnerError`](runtime.md#nowinnererror); `reason`: `"cancelled"`; `source`: `string`; `cancellationReason`: `string`; `operationId?`: `string`; `operator?`: `string`; `rootProviderModel`: [`ProviderModelExecutionEvidence`](runtime.md#providermodelexecutionevidence); \} \| \{ `kind`: `"no-winner"`; `reason`: `"driver-failed"`; `tree`: [`TreeView`](runtime.md#treeview); `downCount`: `number`; `spentTotal`: [`Spend`](runtime.md#spend-1); `dollarLimit?`: `string`; `usage?`: [`SettledUsage`](runtime.md#settledusage-1); `rootStream?`: [`RootStreamReceipt`](runtime.md#rootstreamreceipt); `rootHarnessTranscript?`: [`HarnessTranscriptEvidence`](runtime.md#harnesstranscriptevidence); `continuation?`: [`DriverContinuationRecord`](runtime.md#drivercontinuationrecord); `execution?`: [`AgentExecutionRef`](runtime.md#agentexecutionref); `providerModel?`: [`ProviderModelExecutionEvidence`](runtime.md#providermodelexecutionevidence); `teardownUnconfirmed?`: readonly [`UnconfirmedTeardown`](runtime.md#unconfirmedteardown)[]; `secretsLeft?`: readonly [`LeftoverSecret`](runtime.md#leftoversecret)[]; `seatWaits?`: readonly `object`[]; `leakedReservations?`: readonly [`LeakedReservation`](runtime.md#leakedreservation)[]; `spendGaps?`: readonly [`SpendGap`](runtime.md#spendgap)[]; `fleetYield`: [`FleetYield`](runtime.md#fleetyield); `spentSplit?`: \{ `root`: [`Spend`](runtime.md#spend-1); `children`: [`Spend`](runtime.md#spend-1); \}; `error`: [`NoWinnerError`](runtime.md#nowinnererror); `rootProviderModel`: [`ProviderModelExecutionEvidence`](runtime.md#providermodelexecutionevidence); \} \| \{ `kind`: `"winner"`; `out`: `unknown`; `outRef`: `string`; `resultAfterDeadline?`: `string`; `verdict?`: `DefaultVerdict`; `tree`: [`TreeView`](runtime.md#treeview); `spentTotal`: [`Spend`](runtime.md#spend-1); `dollarLimit?`: `string`; `usage?`: [`SettledUsage`](runtime.md#settledusage-1); `rootStream?`: [`RootStreamReceipt`](runtime.md#rootstreamreceipt); `rootHarnessTranscript?`: [`HarnessTranscriptEvidence`](runtime.md#harnesstranscriptevidence); `continuation?`: [`DriverContinuationRecord`](runtime.md#drivercontinuationrecord); `execution?`: [`AgentExecutionRef`](runtime.md#agentexecutionref); `providerModel?`: [`ProviderModelExecutionEvidence`](runtime.md#providermodelexecutionevidence); `teardownUnconfirmed?`: readonly [`UnconfirmedTeardown`](runtime.md#unconfirmedteardown)[]; `secretsLeft?`: readonly [`LeftoverSecret`](runtime.md#leftoversecret)[]; `spendGaps?`: readonly [`SpendGap`](runtime.md#spendgap)[]; `fleetYield`: [`FleetYield`](runtime.md#fleetyield); `spentSplit?`: \{ `root`: [`Spend`](runtime.md#spend-1); `children`: [`Spend`](runtime.md#spend-1); \}; `spentBreakdown?`: \{ `driverInference`: [`Spend`](runtime.md#spend-1); `childWork`: [`Spend`](runtime.md#spend-1); \}; `rootProviderModel`: [`ProviderModelExecutionEvidence`](runtime.md#providermodelexecutionevidence); \}\>\>

***

### superviseGraphPursuit()

> **superviseGraphPursuit**(`graph`, `opts`): `Promise`\<[`SupervisedPursuitResult`](#supervisedpursuitresult)\<[`GraphResult`](runtime.md#graphresult)\<`unknown`\>\>\>

Graph twin of `supervisePursuit`, using its directory lifecycle and `runGraph` execution.
The directory run id binds the supervised root; spawn-journal edge events own the ledger.
Explicit `reopen` archives the result and resumes this id; ordinary settled re-entry refuses.
Forks and version chains are offered by `supervisePursuit` only.

#### Parameters

##### graph

[`AgentGraph`](runtime.md#agentgraph)

##### opts

[`SuperviseGraphPursuitOptions`](#supervisegraphpursuitoptions)

#### Returns

`Promise`\<[`SupervisedPursuitResult`](#supervisedpursuitresult)\<[`GraphResult`](runtime.md#graphresult)\<`unknown`\>\>\>

***

### discoverDurableSupervisionRun()

> **discoverDurableSupervisionRun**(`runDir`): `Promise`\<[`DurableSupervisionDiscovery`](#durablesupervisiondiscovery)\>

Discover the stable identities recorded by Runtime's durable supervision
files. This is the developer-facing first step before calling
`FileSpawnJournal.loadTree(root)`, `loadSpawnForest(journal, root)`, or
`FileCoordinationLog.load(runId, ownerId)`.

Missing files produce empty collections. A malformed committed JSONL record
still fails loud through the same parser used by the runtime; a torn final
append is ignored because it was never acknowledged as committed.

#### Parameters

##### runDir

`string`

#### Returns

`Promise`\<[`DurableSupervisionDiscovery`](#durablesupervisiondiscovery)\>

***

### readRootStreamReceipt()

> **readRootStreamReceipt**(`runDir`, `file?`): `Promise`\<[`RootStreamReceipt`](runtime.md#rootstreamreceipt) \| `undefined`\>

The receipt for the root stream a run directory holds, recomputed from the file's bytes, or
`undefined` when the directory holds none. This is what a run that never settled — a root that
died mid-turn — gets on its failure record, and it equals what `close()` returned for a run
that did.

#### Parameters

##### runDir

`string`

##### file?

`string` = `ROOT_STREAM_FILE`

#### Returns

`Promise`\<[`RootStreamReceipt`](runtime.md#rootstreamreceipt) \| `undefined`\>

***

### readRootStream()

> **readRootStream**(`runDir`, `options?`): `Promise`\<[`RootStreamRecord`](#rootstreamrecord)[] \| `undefined`\>

Every committed line of the root stream, in order, or `undefined` when there is no file. A
 torn final line from a process that died mid-write is not a record and is left out.

#### Parameters

##### runDir

`string`

##### options?

###### nodeId?

`string`

#### Returns

`Promise`\<[`RootStreamRecord`](#rootstreamrecord)[] \| `undefined`\>

***

### readRunParking()

> **readRunParking**(`runDir`): `Promise`\<[`ParkedRun`](#parkedrun) \| `undefined`\>

Read the journal's bounded parking projection. Undefined means no current parking handoff.

#### Parameters

##### runDir

`string`

#### Returns

`Promise`\<[`ParkedRun`](#parkedrun) \| `undefined`\>
