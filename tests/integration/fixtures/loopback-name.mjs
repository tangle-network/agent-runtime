import dns from 'node:dns'

/**
 * The coordinator fixture needs a name that does not read as loopback for a server on this machine. Some machines resolve
 * `localhost.localdomain` here and some send it elsewhere (a Sandbox box answers every name with its egress proxy, 12-24),
 * so this process answers it itself.
 */
const lookup = dns.lookup
dns.lookup = (name, ...rest) =>
  lookup(/^localhost\.localdomain\.?$/u.test(name) ? '127.0.0.1' : name, ...rest)
