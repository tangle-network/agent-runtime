// The paired test forks this host with only disposable paths in its environment.
const { loadConfig, startServer } = await import(process.env.RUNTIME_BRIDGE_PACKAGE_ENTRY)
const server = await startServer({
  config: { ...loadConfig(process.env), port: 0 },
  handleSignals: false,
  quiet: true,
})
process.once('disconnect', async () => {
  try {
    await server.close()
    process.exit(0)
  } catch (error) {
    console.error(error)
    process.exit(1)
  }
})
process.send({ url: server.url })
