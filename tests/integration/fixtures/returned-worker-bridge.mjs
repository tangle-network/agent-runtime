// The paired test forks this host with only disposable paths in its environment.
const { loadConfig, startServer } = await import(process.env.RUNTIME_BRIDGE_PACKAGE_ENTRY)
const server = await startServer({
  config: { ...loadConfig(process.env), port: 0 },
  handleSignals: false,
  quiet: true,
})
process.on('disconnect', async () => {
  await server.close()
})
process.send({ url: server.url })
