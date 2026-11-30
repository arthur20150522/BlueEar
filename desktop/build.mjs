import { access, copyFile, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { build } from "esbuild";

const portableWindows = process.argv.includes("--portable");
const packageWindows = portableWindows || process.argv.includes("--package");
if (packageWindows) {
  try {
    await access(new URL("../native/publish/BlueEar.Native.exe", import.meta.url));
  } catch {
    throw new Error("Publish BlueEar.Native to native/publish before packaging.");
  }
}

await mkdir("dist", { recursive: true });
const lock = JSON.parse(await readFile("package-lock.json", "utf8"));
const notices = await Promise.all(Object.entries(lock.packages)
  .filter(([directory, metadata]) => directory.startsWith("node_modules/") && !metadata.dev)
  .map(async ([directory, metadata]) => {
    let names;
    try {
      names = await readdir(directory);
    } catch (error) {
      if (error.code === "ENOENT" && metadata.optional) return "";
      throw error;
    }
    const files = names.filter((name) => /^(license|licence|copying|notice)([.-].*)?$/i.test(name));
    const texts = await Promise.all(files.map((name) => readFile(directory + "/" + name, "utf8")));
    return [directory.split("node_modules/").at(-1) + " " + metadata.version, ...texts].join("\n\n");
  }));
await writeFile("dist/THIRD-PARTY-NOTICES.txt", notices.filter(Boolean).join("\n\n==================================================\n\n"));
await Promise.all([
  build({
    entryPoints: { main: "src/main.ts", preload: "src/preload.ts" },
    outdir: "dist",
    outExtension: { ".js": ".cjs" },
    bundle: true,
    platform: "node",
    format: "cjs",
    external: ["electron"],
    target: "node24",
  }),
  build({
    entryPoints: { renderer: "src/renderer.tsx" },
    outdir: "dist",
    bundle: true,
    minify: true,
    platform: "browser",
    target: "chrome140",
    define: { "process.env.NODE_ENV": '"production"' },
  }),
  copyFile("src/index.html", "dist/index.html"),
  copyFile("assets/icon.png", "dist/icon.png"),
]);

if (packageWindows) {
  const { default: builder } = await import("electron-builder");
  await builder.build({
    targets: builder.Platform.WINDOWS.createTarget([portableWindows ? "dir" : "nsis"], builder.Arch.x64),
    publish: "never",
    config: process.env.CSC_LINK || process.env.WIN_CSC_LINK ? { forceCodeSigning: true } : {},
  });
}
