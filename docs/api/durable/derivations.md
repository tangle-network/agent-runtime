[**@tangle-network/agent-runtime**](../README.md)

***

[@tangle-network/agent-runtime](../README.md) / durable/derivations

# durable/derivations

## Interfaces

### SqlAdapter

Minimal SQL driver shape. Implementations forward to whichever client the
deployment already uses; agent-runtime takes no opinion on which.

Parameter placeholders MUST be `?` (positional). All adapters listed in the
file header accept this convention.

#### Methods

##### exec()

> **exec**(`sql`, `params?`): `Promise`\<\{ `rowsAffected`: `number`; \}\>

Execute a write statement (INSERT/UPDATE/DELETE/DDL).

###### Parameters

###### sql

`string`

###### params?

readonly `unknown`[]

###### Returns

`Promise`\<\{ `rowsAffected`: `number`; \}\>

##### query()

> **query**\<`TRow`\>(`sql`, `params?`): `Promise`\<`TRow`[]\>

Execute a read statement (SELECT). Returns rows as plain objects.

###### Type Parameters

###### TRow

`TRow` = `Record`\<`string`, `unknown`\>

###### Parameters

###### sql

`string`

###### params?

readonly `unknown`[]

###### Returns

`Promise`\<`TRow`[]\>

## References

### DerivationBudgetRefused

Re-exports [DerivationBudgetRefused](../durable.md#derivationbudgetrefused)

***

### DerivationCallOptions

Re-exports [DerivationCallOptions](../durable.md#derivationcalloptions)

***

### DerivationClaimOutcome

Re-exports [DerivationClaimOutcome](../durable.md#derivationclaimoutcome)

***

### DerivationDone

Re-exports [DerivationDone](../durable.md#derivationdone)

***

### DerivationFailed

Re-exports [DerivationFailed](../durable.md#derivationfailed)

***

### DerivationFailure

Re-exports [DerivationFailure](../durable.md#derivationfailure)

***

### DerivationFailureKind

Re-exports [DerivationFailureKind](../durable.md#derivationfailurekind)

***

### DerivationFailureRecord

Re-exports [DerivationFailureRecord](../durable.md#derivationfailurerecord)

***

### DerivationHeldClaim

Re-exports [DerivationHeldClaim](../durable.md#derivationheldclaim)

***

### DerivationInput

Re-exports [DerivationInput](../durable.md#derivationinput)

***

### DerivationJson

Re-exports [DerivationJson](../durable.md#derivationjson)

***

### DerivationLedger

Re-exports [DerivationLedger](../durable.md#derivationledger)

***

### DerivationLedgerOptions

Re-exports [DerivationLedgerOptions](../durable.md#derivationledgeroptions)

***

### DerivationLineage

Re-exports [DerivationLineage](../durable.md#derivationlineage)

***

### DerivationObject

Re-exports [DerivationObject](../durable.md#derivationobject)

***

### DerivationOutcome

Re-exports [DerivationOutcome](../durable.md#derivationoutcome)

***

### DerivationPending

Re-exports [DerivationPending](../durable.md#derivationpending)

***

### DerivationRecord

Re-exports [DerivationRecord](../durable.md#derivationrecord)

***

### DerivationRequest

Re-exports [DerivationRequest](../durable.md#derivationrequest)

***

### DerivationRetryPolicy

Re-exports [DerivationRetryPolicy](../durable.md#derivationretrypolicy)

***

### DerivationRun

Re-exports [DerivationRun](../durable.md#derivationrun)

***

### DerivationRunContext

Re-exports [DerivationRunContext](../durable.md#derivationruncontext)

***

### DerivationRunResult

Re-exports [DerivationRunResult](../durable.md#derivationrunresult)

***

### DerivationSuperseded

Re-exports [DerivationSuperseded](../durable.md#derivationsuperseded)

***

### DerivationTransform

Re-exports [DerivationTransform](../durable.md#derivationtransform)

***

### DerivationTransformKind

Re-exports [DerivationTransformKind](../durable.md#derivationtransformkind)

***

### DerivationValidationError

Re-exports [DerivationValidationError](../durable.md#derivationvalidationerror)

***

### derivationKey

Re-exports [derivationKey](../durable.md#derivationkey)

***

### openDerivationLedger

Re-exports [openDerivationLedger](../durable.md#openderivationledger)

***

### createPostgresDerivationStore

Re-exports [createPostgresDerivationStore](../durable.md#createpostgresderivationstore)

***

### createSqliteDerivationStore

Re-exports [createSqliteDerivationStore](../durable.md#createsqlitederivationstore)

***

### DerivationClaimRow

Re-exports [DerivationClaimRow](../durable.md#derivationclaimrow)

***

### DerivationClosureOptions

Re-exports [DerivationClosureOptions](../durable.md#derivationclosureoptions)

***

### DerivationEdge

Re-exports [DerivationEdge](../durable.md#derivationedge)

***

### DerivationFencedWrite

Re-exports [DerivationFencedWrite](../durable.md#derivationfencedwrite)

***

### DerivationInputRole

Re-exports [DerivationInputRole](../durable.md#derivationinputrole)

***

### DerivationOutputRow

Re-exports [DerivationOutputRow](../durable.md#derivationoutputrow)

***

### DerivationState

Re-exports [DerivationState](../durable.md#derivationstate)

***

### DerivationStore

Re-exports [DerivationStore](../durable.md#derivationstore)

***

### PostgresDerivationStoreOptions

Re-exports [PostgresDerivationStoreOptions](../durable.md#postgresderivationstoreoptions)

***

### PostgresListen

Re-exports [PostgresListen](../durable.md#postgreslisten)

***

### SqlDerivationStoreOptions

Re-exports [SqlDerivationStoreOptions](../durable.md#sqlderivationstoreoptions)

***

### StoredDerivation

Re-exports [StoredDerivation](../durable.md#storedderivation)
