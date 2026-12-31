type: patch
---
Requests to an MCP server over HTTP follow a redirect only on the same origin, or from http to https on the same host and the standard ports, and send the request again unchanged. Any other redirect, a 303 included, is refused with an error that says so. If your server redirects elsewhere, set its address to the final one.
