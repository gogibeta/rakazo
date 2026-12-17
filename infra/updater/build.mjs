#!/usr/bin/env node
import { builtinModules } from "node:module";
import path from "node:path";
import { build } from "esbuild";

const builtins = new Set(builtinModules);

await build({
  entryPoints: ["src/index.ts"],
  outfile: "dist/index.js",
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node24",
  sourcemap: true,
  sourcesContent: false,
  conditions: ["node"],
  logLevel: "warning",
  plugins: [
    {
      name: "external-node-modules",
      setup(builder) {
        builder.onResolve({ filter: /^[^./]/ }, async (args) => {
          if (args.pluginData?.inner) return undefined;
          if (args.path.startsWith("node:") || builtins.has(args.path)) {
            return { path: args.path, external: true };
          }
          if (args.path.startsWith("@rakazo/")) return undefined;
          const resolved = await builder.resolve(args.path, {
            kind: args.kind,
            resolveDir: args.resolveDir,
            pluginData: { inner: true },
          });
          if (resolved.errors.length > 0) return resolved;
          const rel = path.relative(path.resolve("dist"), resolved.path);
          return {
            path: rel.startsWith(".") ? rel : `./${rel}`,
            external: true,
          };
        });
      },
    },
  ],
});
