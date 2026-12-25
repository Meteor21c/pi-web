"use strict";
/* eslint-disable @typescript-eslint/no-require-imports -- Runs as packaged CommonJS. */

// Trigger Next's own shutdown handler on either platform. Windows would
// terminate the process immediately if the desktop sent a real SIGTERM.
process.on("disconnect", () => {
  if (!process.emit("SIGTERM", "SIGTERM")) process.exit(0);
  setTimeout(() => process.exit(0), 3_000).unref();
});

const path = require("node:path");
// Packaged macOS .app bundles are signed and read-only, so rotate Next.js preview
// secrets purely in memory before Next loads prerender-manifest / preview-props.
const { prepareInMemoryPreviewSecrets } = require(path.join(process.cwd(), "bin", "rotate-preview-secrets.js"));
if (!prepareInMemoryPreviewSecrets(path.join(process.cwd(), ".next"))) {
  process.exit(1);
}

const nextCli = require.resolve("next/dist/bin/next", { paths: [process.cwd()] });
process.argv[1] = nextCli;
require(nextCli);
