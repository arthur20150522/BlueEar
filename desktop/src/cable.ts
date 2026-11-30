import { app, net } from "electron";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { promisify } from "node:util";

const download = "https://download.vb-audio.com/Download_CABLE/VBCABLE_Driver_Pack46.zip";
const sha256 = "bc44e8974191a5a2427d6c979e2dab08dbb09925f3f435dfa2f0ba3e45b6eb90";
const exec = promisify(execFile);
const temp = resolve(tmpdir());
const stagingName = /^BlueEar-VBCABLE-[a-z0-9]{6}$/i;
let installerOpen = false;

function powershell(script: string, directory: string) {
  const executable = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  return [executable, ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], {
    windowsHide: true,
    env: { ...process.env, BLUEEAR_CABLE_SETUP_DIR: directory, BLUEEAR_CABLE_TEMP: temp },
  }] as const;
}

function isVerified(archive: Buffer): boolean {
  return createHash("sha256").update(archive).digest("hex") === sha256;
}

async function verifiedArchive(): Promise<Buffer> {
  const cache = join(app.getPath("userData"), "driver-cache");
  const file = join(cache, "VBCABLE_Driver_Pack46.zip");
  const cached = await readFile(file).catch(() => null);
  if (cached && isVerified(cached)) return cached;
  const response = await net.fetch(download, { signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const archive = Buffer.from(await response.arrayBuffer());
  if (!isVerified(archive)) throw new Error("Package hash mismatch");
  await mkdir(cache, { recursive: true });
  await writeFile(file, archive);
  return archive;
}

export async function discardCableInstaller(directory: string): Promise<void> {
  const absolute = resolve(directory);
  if (dirname(absolute) === temp && stagingName.test(basename(absolute)))
    await rm(absolute, { recursive: true, force: true }).catch(() => {});
}

export async function prepareCableInstaller(): Promise<string> {
  if (installerOpen) throw new Error("VB-CABLE 官方安装器已打开。");
  const directory = await mkdtemp(join(temp, "BlueEar-VBCABLE-"));
  try {
    const archive = await verifiedArchive();
    await writeFile(join(directory, "driver.zip"), archive);
    await exec(...powershell(`
      $ErrorActionPreference = 'Stop'
      $directory = $env:BLUEEAR_CABLE_SETUP_DIR
      $archive = Join-Path $directory 'driver.zip'
      $payload = Join-Path $directory 'setup'
      Add-Type -AssemblyName System.IO.Compression.FileSystem
      [IO.Compression.ZipFile]::ExtractToDirectory($archive, $payload)
      Remove-Item -LiteralPath $archive
    `, directory));
    return directory;
  } catch {
    await discardCableInstaller(directory);
    throw new Error("无法下载或验证官方 VB-CABLE 安装包。请重试，或打开官方下载页。");
  }
}

export function openCableInstaller(directory: string): Promise<void> {
  if (installerOpen) throw new Error("VB-CABLE 官方安装器已打开。");
  installerOpen = true;
  return new Promise((resolve, reject) => {
    const child = execFile(...powershell(`
      $ErrorActionPreference = 'Stop'
      $directory = [IO.Path]::GetFullPath($env:BLUEEAR_CABLE_SETUP_DIR)
      $temp = [IO.Path]::GetFullPath($env:BLUEEAR_CABLE_TEMP)
      if ([IO.Path]::GetDirectoryName($directory) -ne $temp -or [IO.Path]::GetFileName($directory) -notmatch '^BlueEar-VBCABLE-[a-z0-9]{6}$') {
        throw 'Invalid installer staging folder'
      }
      try {
        $payload = Join-Path $directory 'setup'
        $path = Join-Path $payload 'VBCABLE_Setup_x64.exe'
        if ((Get-AuthenticodeSignature -LiteralPath $path).Status -ne 'Valid') { throw 'Invalid installer signature' }
        $installer = Start-Process -FilePath $path -WorkingDirectory $payload -Verb RunAs -PassThru
        [Console]::WriteLine('started')
        $installer.WaitForExit()
      } finally {
        Remove-Item -LiteralPath $directory -Recurse -Force -ErrorAction SilentlyContinue
      }
    `, directory), (error) => {
      installerOpen = false;
      if (error) void discardCableInstaller(directory);
      reject(new Error("未能打开官方 VB-CABLE 安装器。请确认安装包签名和 Windows 管理员授权后重试。"));
    });
    child.stdout?.once("data", (data: Buffer) => {
      if (data.toString().trim() === "started") resolve();
    });
  });
}
