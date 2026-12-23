[**@tangle-network/agent-runtime**](README.md)

***

[@tangle-network/agent-runtime](README.md) / tool-loop

# tool-loop

## Interfaces

### ToolLoopCall

#### Properties

##### toolCallId?

> `optional` **toolCallId?**: `string`

##### toolName

> **toolName**: `string`

##### args

> **args**: `Record`\<`string`, `unknown`\>

##### providerFields?

> `optional` **providerFields?**: `Record`\<`string`, `unknown`\>

Provider-specific fields the model attached to this call, echoed back on
its assistant `tool_calls` entry in the next request. Gemini 3 returns
`extra_content: { google: { thought_signature } }` on each call and answers
HTTP 400 when the next request omits it.

***

### ToolLoopAssistantToolCall

One OpenAI-shaped tool-call entry carried on an assistant message, plus any
 provider-specific fields the model attached to the call (`ToolLoopCall.providerFields`).

#### Indexable

> \[`providerField`: `string`\]: `unknown`

#### Properties

##### id

> **id**: `string`

##### type

> **type**: `"function"`

##### function

> **function**: `object`

###### name

> **name**: `string`

###### arguments

> **arguments**: `string`

***

### ToolProgressUpdate

One progress report from a running tool, shaped like an MCP `notifications/progress`
payload: a free-text `message`, a monotonic `progress` count with an optional
`total`, and any structured `data` the caller's UI understands.

#### Properties

##### message?

> `optional` **message?**: `string`

##### progress?

> `optional` **progress?**: `number`

##### total?

> `optional` **total?**: `number`

##### data?

> `optional` **data?**: `unknown`

***

### ToolCallContext

What the loop hands a running tool besides its call.

#### Properties

##### progress

> **progress**: (`update`) => `void`

Report progress while the call runs. The streaming loop yields each update as a
`tool_progress` step, in order, before the call's `tool_result`; updates sent after
the call settles are dropped.

###### Parameters

###### update

[`ToolProgressUpdate`](#toolprogressupdate)

###### Returns

`void`

***

### HistoryShortened

One shortening of the conversation: the provider refused a request as longer than the model's
 context window, so the loop replaced the oldest middle messages with a short note and sent the
 turn again. Answers from here on rest on the shortened conversation.

#### Properties

##### turn

> **turn**: `number`

The model turn that was refused, 1-based.

##### messagesBefore

> **messagesBefore**: `number`

Messages in the refused request, the system prompt included.

##### messagesAfter

> **messagesAfter**: `number`

Messages in the request sent in its place, the note included.

***

### ToolLoopResult

#### Properties

##### finalText

> **finalText**: `string`

##### toolResults

> **toolResults**: `object`[]

###### call

> **call**: [`ToolLoopCall`](#toolloopcall)

###### label

> **label**: `string`

###### outcome

> **outcome**: [`ToolCallOutcome`](#toolcalloutcome)

##### turns

> **turns**: `number`

##### stopReason

> **stopReason**: [`ToolLoopStopReason`](#toolloopstopreason)

##### ~~cappedOut~~

> **cappedOut**: `boolean`

###### Deprecated

Use `stopReason !== 'completed'` instead.

##### historyShortened?

> `optional` **historyShortened?**: [`HistoryShortened`](#historyshortened)[]

Each shortening, in order. Absent when every request carried the full history.

***

### RunToolLoopOptions

#### Properties

##### systemPrompt

> **systemPrompt**: `string`

##### userMessage

> **userMessage**: `string`

##### priorMessages?

> `optional` **priorMessages?**: [`ToolLoopMessage`](#toolloopmessage)[]

##### streamTurn

> **streamTurn**: (`messages`) => `AsyncIterable`\<[`ToolLoopEvent`](#toolloopevent)\>

###### Parameters

###### messages

[`ToolLoopMessage`](#toolloopmessage)[]

###### Returns

`AsyncIterable`\<[`ToolLoopEvent`](#toolloopevent)\>

##### executeToolCall

> **executeToolCall**: [`ToolCallExecutor`](#toolcallexecutor)

##### onToolProgress?

> `optional` **onToolProgress?**: (`call`, `update`) => `void`

Receives each progress update a running tool reports, in order.

###### Parameters

###### call

[`ToolLoopCall`](#toolloopcall)

###### update

[`ToolProgressUpdate`](#toolprogressupdate)

###### Returns

`void`

##### isExecutableTool

> **isExecutableTool**: (`toolName`) => `boolean`

###### Parameters

###### toolName

`string`

###### Returns

`boolean`

##### maxToolTurns?

> `optional` **maxToolTurns?**: `number`

Runaway-backstop cap. Default 200 — set far above any legitimate workflow.
 For per-workflow limits, use `maxCostUsd` or `deadlineMs` instead.

##### deadlineMs?

> `optional` **deadlineMs?**: `number`

Wall-clock deadline in ms since epoch (Date.now()-based). When exceeded the
 loop stops with stopReason `deadline`.

##### maxCostUsd?

> `optional` **maxCostUsd?**: `number`

Maximum total cost in USD. Requires `costOf` to meter each tool call.

##### costOf?

> `optional` **costOf?**: (`call`, `outcome`) => `number`

Return the USD cost of one outcome. Required for `maxCostUsd` to work.

###### Parameters

###### call

[`ToolLoopCall`](#toolloopcall)

###### outcome

[`ToolCallOutcome`](#toolcalloutcome)

###### Returns

`number`

##### maxConcurrentToolCalls?

> `optional` **maxConcurrentToolCalls?**: `number`

How many of one model turn's calls run at once. Default 1: one at a time, in call order.
 Above 1, results and tool messages still keep call order; once `maxCostUsd` is spent no
 further call starts, and the turn stops with `budget` after the started calls settle.

##### renderResult?

> `optional` **renderResult?**: (`label`, `outcome`) => `string`

###### Parameters

###### label

`string`

###### outcome

[`ToolCallOutcome`](#toolcalloutcome)

###### Returns

`string`

##### labelFor?

> `optional` **labelFor?**: (`call`) => `string`

###### Parameters

###### call

[`ToolLoopCall`](#toolloopcall)

###### Returns

`string`

##### runId?

> `optional` **runId?**: `string`

##### scenarioId?

> `optional` **scenarioId?**: `string`

##### hooks?

> `optional` **hooks?**: [`RuntimeHooks`](index.md#runtimehooks)

***

### StreamToolLoopOptions

#### Type Parameters

##### Raw

`Raw`

#### Properties

##### systemPrompt

> **systemPrompt**: `string`

##### userMessage?

> `optional` **userMessage?**: `string`

Omit to continue a checkpointed turn whose `priorMessages` already end with tool results.

##### priorMessages?

> `optional` **priorMessages?**: [`ToolLoopMessage`](#toolloopmessage)[]

##### streamTurn

> **streamTurn**: (`messages`) => `AsyncIterable`\<`Raw`\>

###### Parameters

###### messages

[`ToolLoopMessage`](#toolloopmessage)[]

###### Returns

`AsyncIterable`\<`Raw`\>

##### extractText

> **extractText**: (`event`) => `string`

###### Parameters

###### event

`Raw`

###### Returns

`string`

##### extractToolCall

> **extractToolCall**: (`event`) => [`ToolLoopCall`](#toolloopcall) \| `null`

###### Parameters

###### event

`Raw`

###### Returns

[`ToolLoopCall`](#toolloopcall) \| `null`

##### isExecutableTool

> **isExecutableTool**: (`toolName`) => `boolean`

###### Parameters

###### toolName

`string`

###### Returns

`boolean`

##### executeToolCall

> **executeToolCall**: [`ToolCallExecutor`](#toolcallexecutor)

##### maxToolTurns?

> `optional` **maxToolTurns?**: `number`

Runaway-backstop cap. Default 200 — set far above any legitimate workflow.

##### deadlineMs?

> `optional` **deadlineMs?**: `number`

Wall-clock deadline in ms since epoch (Date.now()-based).

##### maxCostUsd?

> `optional` **maxCostUsd?**: `number`

Maximum total cost in USD. Requires `costOf` to meter each tool call.

##### costOf?

> `optional` **costOf?**: (`call`, `outcome`) => `number`

Return the USD cost of one outcome. Required for `maxCostUsd` to work.

###### Parameters

###### call

[`ToolLoopCall`](#toolloopcall)

###### outcome

[`ToolCallOutcome`](#toolcalloutcome)

###### Returns

`number`

##### maxConcurrentToolCalls?

> `optional` **maxConcurrentToolCalls?**: `number`

How many of one model turn's calls run at once. Default 1: one at a time, in call order.
 Above 1, each call's `tool_progress` streams as it lands; `tool_result`s and tool messages
 keep call order. Once `maxCostUsd` is spent no further call starts, and the turn stops
 with `budget` after the started calls settle.

##### renderResult?

> `optional` **renderResult?**: (`label`, `outcome`) => `string`

###### Parameters

###### label

`string`

###### outcome

[`ToolCallOutcome`](#toolcalloutcome)

###### Returns

`string`

##### labelFor?

> `optional` **labelFor?**: (`call`) => `string`

###### Parameters

###### call

[`ToolLoopCall`](#toolloopcall)

###### Returns

`string`

##### runId?

> `optional` **runId?**: `string`

##### scenarioId?

> `optional` **scenarioId?**: `string`

##### hooks?

> `optional` **hooks?**: [`RuntimeHooks`](index.md#runtimehooks)

## Type Aliases

### ToolCallOutcome

> **ToolCallOutcome** = \{ `ok`: `true`; `result`: `unknown`; \} \| \{ `ok`: `false`; `code`: `string`; `message`: `string`; `status?`: `number`; \}

Outcome of one tool dispatch — structurally compatible with a hub/integration
 tool-outcome union, so callers can fold either through the loop.

***

### ToolLoopMessage

> **ToolLoopMessage** = `object`

A message in the running conversation the loop sends to `streamTurn`.

The base `{ role, content }` covers `system` / `user` / plain `assistant`
turns. Two optional fields carry the OpenAI function-calling contract so a
strict model (Claude, and any OpenAI-compatible provider that validates tool
history) reads its own tool use back instead of re-issuing the same call:

  - an assistant turn that emitted tool calls carries `tool_calls`, and its
    `content` is `null` when the turn was tool-only;
  - each tool result is its own `{ role: 'tool', tool_call_id, content }`
    message keyed to the call that produced it.

Widening is additive: a `streamTurn` that reads only `role` + `content` still
works; one that forwards the whole message to an OpenAI-compatible endpoint
now sends correct tool history.

#### Properties

##### role

> **role**: `string`

##### content

> **content**: `string` \| `null`

##### tool\_calls?

> `optional` **tool\_calls?**: [`ToolLoopAssistantToolCall`](#toolloopassistanttoolcall)[]

##### tool\_call\_id?

> `optional` **tool\_call\_id?**: `string`

***

### ToolCallExecutor

> **ToolCallExecutor** = (`call`, `context`) => `Promise`\<[`ToolCallOutcome`](#toolcalloutcome)\>

Executes one tool call. Implementations that take only the call stay valid.

#### Parameters

##### call

[`ToolLoopCall`](#toolloopcall)

##### context

[`ToolCallContext`](#toolcallcontext)

#### Returns

`Promise`\<[`ToolCallOutcome`](#toolcalloutcome)\>

***

### ToolLoopEvent

> **ToolLoopEvent** = \{ `type`: `"text"`; `text`: `string`; \} \| \{ `type`: `"tool_call"`; `call`: [`ToolLoopCall`](#toolloopcall); \} \| \{ `type`: `"other"`; `event`: `unknown`; \}

***

### ToolLoopStopReason

> **ToolLoopStopReason** = `"completed"` \| `"stuck-loop"` \| `"backstop"` \| `"deadline"` \| `"budget"`

Why the loop stopped. `completed` = model finished naturally; `stuck-loop` =
 ≥3 consecutive model turns issuing the same calls (tool + args); `backstop` = hit the
 runaway-backstop cap (200 by default); `deadline` = wall-clock deadlineMs
 exceeded; `budget` = maxCostUsd exhausted. Non-`completed` stops are infra /
 resource outcomes — eval scoring must distinguish them from capability failure.

***

### StreamToolLoopYield

> **StreamToolLoopYield**\<`Raw`\> = \{ `kind`: `"event"`; `event`: `Raw`; `historyShortened?`: [`HistoryShortened`](#historyshortened)[]; \} \| \{ `kind`: `"tool_progress"`; `toolName`: `string`; `toolCallId?`: `string`; `update`: [`ToolProgressUpdate`](#toolprogressupdate); \} \| \{ `kind`: `"tool_result"`; `toolName`: `string`; `toolCallId?`: `string`; `label`: `string`; `outcome`: [`ToolCallOutcome`](#toolcalloutcome); \} \| \{ `kind`: `"capped"`; `pending`: `number`; `stopReason`: `Exclude`\<[`ToolLoopStopReason`](#toolloopstopreason), `"completed"`\>; `messages?`: [`ToolLoopMessage`](#toolloopmessage)[]; \}

#### Type Parameters

##### Raw

`Raw`

#### Union Members

##### Type Literal

\{ `kind`: `"event"`; `event`: `Raw`; `historyShortened?`: [`HistoryShortened`](#historyshortened)[]; \}

###### kind

> **kind**: `"event"`

###### event

> **event**: `Raw`

###### historyShortened?

> `optional` **historyShortened?**: [`HistoryShortened`](#historyshortened)[]

On the first event after a shortening only: each one since the previous event. The turn
 this event opens was answered from the shortened conversation.

***

##### Type Literal

\{ `kind`: `"tool_progress"`; `toolName`: `string`; `toolCallId?`: `string`; `update`: [`ToolProgressUpdate`](#toolprogressupdate); \}

***

##### Type Literal

\{ `kind`: `"tool_result"`; `toolName`: `string`; `toolCallId?`: `string`; `label`: `string`; `outcome`: [`ToolCallOutcome`](#toolcalloutcome); \}

***

##### Type Literal

\{ `kind`: `"capped"`; `pending`: `number`; `stopReason`: `Exclude`\<[`ToolLoopStopReason`](#toolloopstopreason), `"completed"`\>; `messages?`: [`ToolLoopMessage`](#toolloopmessage)[]; \}

###### kind

> **kind**: `"capped"`

###### pending

> **pending**: `number`

###### stopReason

> **stopReason**: `Exclude`\<[`ToolLoopStopReason`](#toolloopstopreason), `"completed"`\>

###### messages?

> `optional` **messages?**: [`ToolLoopMessage`](#toolloopmessage)[]

On `deadline` only: the conversation after the system prompt, every tool call answered.
 Passing it back as `priorMessages` with no `userMessage` continues the same turn. The last
 `user` message is always the caller's own, never the note a shortening leaves.

## Functions

### runToolLoop()

> **runToolLoop**(`opts`): `Promise`\<[`ToolLoopResult`](#toolloopresult)\>

Run the bounded tool loop and return the final text + every executed tool
 outcome. Awaitable — callers needing to stream events to a UI use
 [streamToolLoop](#streamtoolloop).

#### Parameters

##### opts

[`RunToolLoopOptions`](#runtoolloopoptions)

#### Returns

`Promise`\<[`ToolLoopResult`](#toolloopresult)\>

***

### streamToolLoop()

> **streamToolLoop**\<`Raw`\>(`opts`): `AsyncGenerator`\<[`StreamToolLoopYield`](#streamtoolloopyield)\<`Raw`\>, `void`, `unknown`\>

Streaming bounded tool loop: yields each raw turn event (the caller maps +
 telemetries + re-emits it), marked with `historyShortened` when old messages were
 dropped to get it, each `tool_progress` a running tool reports, and
 each executed `tool_result`; emits one `capped` if it stops for any
 non-completed reason with calls still pending.

#### Type Parameters

##### Raw

`Raw`

#### Parameters

##### opts

[`StreamToolLoopOptions`](#streamtoolloopoptions)\<`Raw`\>

#### Returns

`AsyncGenerator`\<[`StreamToolLoopYield`](#streamtoolloopyield)\<`Raw`\>, `void`, `unknown`\>
