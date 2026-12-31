type: patch
---
Requests to an MCP server over HTTP follow a redirect only on the same origin, or from http to https on the same host, and send the request again unchanged. A redirect to another origin is refused with an error that names it. If your server redirects to another origin, set its address to the final one.
