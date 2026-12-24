import { buildApp } from './app.js';

async function main() {
  const ctx = await buildApp();
  await ctx.listen(ctx.config.port, ctx.config.host);
  console.log(
    `Tomato Live (Express.js) listening on http://${ctx.config.host}:${ctx.config.port} (docs at /docs, backend=${ctx.locationStore.backendName})`
  );

  const shutdown = async () => {
    await ctx.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  console.error('Failed to start Tomato Live:', err);
  process.exit(1);
});
