import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { gzipSync } from "node:zlib";

const MYGO_DIR = resolve(import.meta.dirname, "..");
const REPO_ROOT = resolve(MYGO_DIR, "..");

const { values: args } = parseArgs({
  options: {
    // Write scratch cross-compile binaries outside the repository by default.
    out: { type: "string", default: join(tmpdir(), "covel-mygo-cross-build") },
  },
});

const OUT_DIR = resolve(args.out);

type Target = { goos: string; goarch: string; ext: string };

const TARGETS: Target[] = [
  { goos: "darwin", goarch: "arm64", ext: "" },
  { goos: "windows", goarch: "amd64", ext: ".exe" },
  { goos: "linux", goarch: "amd64", ext: "" },
];

function readVersion(): string {
  const pkg = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8")) as { version?: string };
  return pkg.version ?? "0.1.0-rc1";
}

function mb(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

mkdirSync(OUT_DIR, { recursive: true });
const version = readVersion();
const shellVer = `${version}-mygo`;

console.log(`Cross-compiling Covel MyGo WebView shell binaries for size benchmarking (CGO_ENABLED=0, v${shellVer})`);
console.log(`Output directory (raw binaries only; use \`mygo build\` for full bundles): ${OUT_DIR}\n`);

for (const target of TARGETS) {
  const outName = `covel-mygo-${target.goos}-${target.goarch}${target.ext}`;
  const outPath = join(OUT_DIR, outName);
  const baseFlags = `-s -w -X github.com/egoist/mygo.production=1 -X main.shellVersion=${shellVer}`;
  const ldflags = target.goos === "windows" ? `${baseFlags} -H=windowsgui` : baseFlags;

  const t0 = performance.now();
  execFileSync(
    "go",
    [
      "build",
      "-trimpath",
      "-tags",
      "mygo_noinspector,mygo_nodownload",
      "-ldflags",
      ldflags,
      "-o",
      outPath,
      ".",
    ],
    {
      cwd: MYGO_DIR,
      stdio: "inherit",
      env: {
        ...process.env,
        CGO_ENABLED: "0",
        GOOS: target.goos,
        GOARCH: target.goarch,
      },
    },
  );
  const elapsedMs = Math.round(performance.now() - t0);
  const rawBytes = statSync(outPath).size;
  const gzBytes = gzipSync(readFileSync(outPath), { level: 6 }).byteLength;
  console.log(
    `  ${target.goos}/${target.goarch.padEnd(6)} -> ${outName.padEnd(32)} raw=${mb(rawBytes).padStart(8)}  gzip-6=${mb(gzBytes).padStart(8)}  (${elapsedMs}ms)`,
  );
}
