type: patch
---
An agent whose tool calls Runtime makes itself (`materializeLocalMcp`, `createMcpEnvironment`) no longer loses the end of a long tool result. It sees the start, cut between two paragraphs or lines, with a note on how much is left, and reads on or searches the rest with a new tool, `read_tool_result`. Before, everything after 2,000 characters (1,500 in an environment) was dropped and nothing said so. Such an agent is offered one tool more than before.

The analyst of a failed run now sees the first and the last steps of a long run, and how many are not shown. Before, it saw only the first 7,000 characters, so the end was missing.
