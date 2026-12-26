import { parseArgs } from "node:util";
import { createServer } from "vite";

const { values } = parseArgs({ options: { port: { type: "string" } } });
const port = Number(values.port ?? "5195");
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Choose a port from 1 to 65535.");
if (process.env.VERCEL_ENV) throw new Error("The demo server is for local development only.");

// Ignore inherited app settings and local env files without modifying either.
// The demo has its own browser origin, listens on loopback and uses no credentials.
for (const name of Object.keys(process.env)) {
  if (name.startsWith("VITE_")) delete process.env[name];
}
process.env.VITE_APP_ENV = "development";
process.env.VITE_APP_MODE = "demo";
const server = await createServer({
  mode: "demo",
  envDir: false,
  cacheDir: `node_modules/.vite-demo-${port}`,
  server: {
    host: "127.0.0.1", port, strictPort: values.port !== undefined,
    headers: { "Content-Security-Policy": "connect-src 'self' ws://127.0.0.1:*; img-src 'self' data: blob:; form-action 'self'" },
  },
});
const env = server.config.env;
if (env.VITE_APP_MODE !== "demo" || env.VITE_APP_ENV !== "development" ||
    env.VITE_APP_VARIANT || env.VITE_CONVEX_URL || env.VITE_AUTH0_CLIENT_ID || env.VITE_AUTH0_DOMAIN) {
  await server.close();
  throw new Error("Demo settings were overridden. Stopping before opening a connection.");
}
await server.listen();
console.log("Local demo with fictional records. Open People to see the demo notice.");
server.printUrls();
server.bindCLIShortcuts({ print: true });
