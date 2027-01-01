// The answer is the last JSON the message presents, and it counts only when it is whole and no
// other object, empty or cut off, comes after it. Each case is a final message and what it settles.
// final-json-rule.test.ts reads them; runtime-failure-bridge.test.ts sends them through a Bridge.

/** The message has no answer. */
const refused = undefined

const fence = (label: string, body: string) => `\`\`\`${label}\n${body}\n\`\`\``
const json = (value: unknown) => fence('json', JSON.stringify(value))
const bare = '{"approved":true}'
const [draft, answer] = [{ approved: false }, { approved: true }]
const quoted = { body: 'Use:\n```ts\nx()\n```' }
// Bridge keeps a run's answer in an event, and an event holds at most 1,024 items in one list.
const checks = Array.from({ length: 1000 }, (_, id) => ({ id }))
const drafted = `Draft:\n${json(draft)}\n`

type FinalJsonCase = readonly [rule: string, message: string, settles: unknown]

export const finalJsonCases: readonly FinalJsonCase[] = [
  // One answer, wherever the message puts it.
  ['the whole message', bare, answer],
  ['an empty object as the whole message', '{}', {}],
  ['a json fence', json(answer), answer],
  ['prose around a json fence', `Here:\n\n${json(answer)}\n\nThat covers it.`, answer],
  ['a fence inside a string', `Review:\n${json(quoted)}`, quoted],
  ['a fence inside a string, then prose', `Review:\n${json(quoted)}\nDone.`, quoted],
  ['a json fence inside a longer fence', `\`\`\`\`md\n${json(answer)}\n\`\`\`\``, answer],
  ['an object after prose', `Reasons.\n\n${JSON.stringify(answer, null, 2)}`, answer],
  ['an unlabelled fence after prose', `Reasons.\n${fence('', bare)}`, answer],
  [
    'a long list of objects, one on each line',
    `Result:\n{"checks":[\n${checks.map((check) => JSON.stringify(check)).join(',\n')}\n]}`,
    { checks },
  ],
  ['a list in a json fence', json([1]), [1]],

  // A draft before the answer is superseded, by an empty object too.
  ['a second json fence', `${drafted}Corrected:\n${json(answer)}\nDone.`, answer],
  ['an object, then a json fence', `${JSON.stringify(draft)}\n\n${json(answer)}`, answer],
  ['two objects', `${JSON.stringify(draft)}\n${bare}`, answer],
  ['a draft, then an unlabelled fence', `${drafted}Final:\n${fence('', bare)}`, answer],
  ['a draft, then an empty unlabelled fence', `${drafted}Final:\n${fence('', '{}')}`, {}],

  // An object after the last json fence competes with it.
  ['a later object', `${drafted}Corrected:\n${bare}`, refused],
  ['a later object, then prose', `${drafted}Corrected:\n${bare}\nDone.`, refused],
  ['a later object in a sentence', `${drafted}On re-reading, it is ${bare}.`, refused],
  ['a later object in a list', `${drafted}- ${bare}`, refused],
  ['a later object in a quote', `${drafted}> {\n>   "approved": true\n> }`, refused],
  ['a later list of objects', `${drafted}Corrected:\n[${bare}]`, refused],
  ['a later object in a js fence', `${drafted}${fence('js', bare)}\nDone.`, refused],
  ['a later list in a js fence', `${drafted}${fence('js', `[${bare}]`)}\nDone.`, refused],
  [
    'a later object in a quoted js fence',
    `${drafted}> \`\`\`js\n> ${bare}\n> \`\`\`\nDone.`,
    refused,
  ],
  ['a later empty object', `${drafted}Corrected:\n{}`, refused],
  ['a later empty object with a gap', `${drafted}Corrected:\n{\n}\nDone.`, refused],
  ['a later empty object in a js fence', `${drafted}${fence('js', '{}')}\nDone.`, refused],
  [
    'a later object behind inline backticks',
    `${drafted}Use \`\`\`foo\`\`\` then\nCorrected:\n${bare}\n${fence('sh', 'ls')}`,
    refused,
  ],
  [
    'a later object behind punctuated inline backticks',
    `${drafted}Use \`\`\`foo\`\`\`, then\nCorrected:\n${bare}\n${fence('sh', 'ls')}`,
    refused,
  ],

  // A cut-off answer is refused; neither an earlier draft nor a part of it stands in.
  ['a cut-off json fence', `${drafted}Corrected:\n\`\`\`json\n{"approved":`, refused],
  ['a cut-off later object', `${drafted}Corrected:\n{"approved`, refused],
  ['a cut-off opening brace', `${drafted}Corrected:\n{`, refused],
  ['a list cut off after its first member', `Result:\n{"checks":[\n${bare}`, refused],
  ['an object cut off after its first key', `Result:\n{"review":\n${bare}`, refused],
  ['an object cut off after a key and a space', `Result:\n{"review" :\n${bare}`, refused],
  ['a list cut off after a null', `[null,\n${bare}`, refused],
  ['a list cut off after a member, a space and a comma', `[{"id":1} ,\n${bare}`, refused],
  ['a list cut off before a comma', `[{"id":1}\n${bare}`, refused],
  ['a list cut off inside another list', `{"rows":[[1,2],\n[\n${bare}`, refused],
  [
    'an object cut off after a string with brackets',
    `{"note":"a } and a ]",\n"review":\n${bare}`,
    refused,
  ],
  ['an object cut off inside a string', `{"note":"All good\n${bare}`, refused],
  [
    'an object cut off after a string with open quotes',
    `{"note":"say "hi"","review":\n${bare}`,
    refused,
  ],
  ['inches, then an object cut off after a key', `5" x {"review":\n${bare}`, refused],
  ['inches, then a list cut off after a null', `5" x [null,\n${bare}`, refused],
  [
    'feet and two inch marks, then an object cut off',
    `5" x 10' by 3" {"review":\n${bare}`,
    refused,
  ],
  [
    'inches before and inside an object cut off after a key',
    `5" x {"size":"3"","review":\n${bare}`,
    refused,
  ],
  ['a quoted list cut off after its first key', `It sent "[{"review":\n${bare}`, refused],
  ['a list cut off after a later member', `{"checks":[\n{"id":1},\n${bare}`, refused],

  // Prose before an object that leaves no JSON open.
  ['a quoted word and a colon', `The "answer":\n${bare}`, answer],
  ['a citation and a comma', `As shown in [1],\n${bare}`, answer],
  ['a half-open interval', `For x in [0, 1):\n${bare}`, answer],
  ['a quoted brace', `It starts with a "{" sign:\n${bare}`, answer],
  ['code that was cut off', `if (x) {\n  return\n\n${bare}`, answer],
  ['an inch mark', `A 5" pipe fits:\n${bare}`, answer],
  ['an inch mark in brackets', `The pipe [5" wide] fits:\n${bare}`, answer],
  ['two quoted brackets', `It starts with a "{" or "[" sign:\n${bare}`, answer],
  ['brackets quoted together', `The prefix "[{" starts a list of objects:\n${bare}`, answer],

  // What follows an answer without competing with it.
  ['program output', `${json(answer)}\nIt printed:\n${fence('', '42')}`, answer],
  [
    'code with braces of its own',
    `${json(answer)}\nThe cause:\n${fence('ts', 'if (x)\n{\n  y({ "a": 1 }, {})\n}')}\nDone.`,
    answer,
  ],
  ['a placeholder and a citation', `${json(answer)}\n{file} is a placeholder, see [1].`, answer],

  // Prose holds lists and numbers too, so nothing may follow one, and none competes with an object.
  ['text after a list', `${json([1])}\nCorrected:\n[2]`, refused],
  ['text after an object with no fence', `${bare}\nThat covers the review.`, refused],
  ['a number too large for JSON', '{"approved":1e999}', refused],
  ['no JSON', 'The review passed.', refused],
]
