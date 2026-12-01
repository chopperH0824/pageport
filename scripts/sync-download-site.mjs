#!/usr/bin/env node
/**
 * 根据 release/ 里的 macOS DMG 与 Windows 安装程序，更新本地下载站元数据。
 * 只有显式传入 --deploy 时才同步到服务器。
 *
 *   node scripts/sync-download-site.mjs
 *   node scripts/sync-download-site.mjs --github
 *   PAGEPORT_SSH_HOST=<host> node scripts/sync-download-site.mjs --github --deploy
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { load } from "cheerio";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const pkgPath = path.join(rootDir, "package.json");
const releaseDir = path.join(rootDir, "release");
const siteDir = path.join(rootDir, "site");
const latestJsonPath = path.join(siteDir, "downloads", "latest.json");
const indexPath = path.join(siteDir, "index.html");

const HIGHLIGHTS = [
  "在可视化编辑器中拖动表格竖线调整列宽、拖动横线调整行高，尺寸保留在 Markdown 源文件与发布稿中。",
  "桌面版自动恢复过期会话，保留未保存编辑，可继续导入、编辑或保存；发布仍需重新核对并确认。",
  "修复带图片文稿重复发布时同名附件导致的 400 错误，并明确提示发布失败步骤。",
  "保留 Confluence Word 表格的像素列宽、表宽、明确行高和单元格间距，编辑后继续保留。",
  "支持按空间与页面名称识别 Confluence 链接，不再要求手动寻找 pageId。",
  "保留图片每次引用的显示宽高，修复发布后图片按原始像素放大的问题。",
  "修复混合图片 Word 导入：在线图片引用在编辑与发布同步后保留，不再误报缺图阻断。",
  "内嵌图片作为附件发布；在线图片保留原地址并提示认证边界，不自动下载。",
  "修复左侧目录跳转，支持从编辑、发布预览、源文件和检查项定位到正文标题。",
  "本地保存可选 DOCX、Word 兼容 DOC 或 Markdown，已载入的本地图片随文件内嵌保存。",
  "DOCX 导出逐张核对内嵌图片完整性；缺图或仅有远程地址时明确提示，不静默丢图。",
  "移除固定导入体积、图片大小和数量上限，保留异常压缩包、加密与转换超时保护。",
  "新增解压即用的本地浏览器网关，无需安装 Node、Go 或 Word。"
];
const githubToken = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;

const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
const version = pkg.version;

function readInstaller(spec) {
  const filePath = path.join(releaseDir, spec.filename);
  if (!fs.existsSync(filePath)) {
    if (!process.argv.includes("--github")) console.warn(`未找到 ${spec.label} 安装包：${spec.filename}`);
    return null;
  }
  const stat = fs.statSync(filePath);
  const sha256 = crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
  return {
    id: spec.id,
    os: spec.os,
    arch: spec.arch,
    label: spec.label,
    detail: spec.detail,
    filename: spec.filename,
    latestAlias: spec.latestAlias,
    sizeBytes: stat.size,
    sizeFormatted: `${(stat.size / (1024 * 1024)).toFixed(1)} MB`,
    sha256,
    directDownloadUrl: `/downloads/${spec.latestAlias}`,
    versionedDownloadUrl: `/downloads/${spec.filename}`,
    githubDownloadUrl: `https://github.com/chopperH0824/pageport/releases/download/v${version}/${spec.filename}`,
    mtime: stat.mtime
  };
}

let assets = [
  readInstaller({
    id: "mac",
    os: "macOS",
    arch: "arm64",
    label: "macOS",
    detail: "Apple Silicon · macOS 13+",
    filename: `PagePort-${version}-arm64.dmg`,
    latestAlias: "PagePort-latest-arm64.dmg"
  }),
  readInstaller({
    id: "windows",
    os: "Windows",
    arch: "x64",
    label: "Windows",
    detail: "Windows 10/11 x64",
    filename: `PagePort-${version}-x64-setup.exe`,
    latestAlias: "PagePort-latest-x64-setup.exe"
  })
].filter(Boolean);
let gateways = [
  readInstaller({ id: "mac", os: "macOS", arch: "arm64", label: "macOS", detail: "Apple Silicon · macOS 13+", filename: `PagePort-${version}-arm64-gateway.zip`, latestAlias: "PagePort-latest-arm64-gateway.zip" }),
  readInstaller({ id: "windows", os: "Windows", arch: "x64", label: "Windows", detail: "Windows 10/11 x64", filename: `PagePort-${version}-x64-gateway.zip`, latestAlias: "PagePort-latest-x64-gateway.zip" })
].filter(Boolean);

let publishedAt;
if (process.argv.includes("--github")) {
  const response = await fetch(`https://api.github.com/repos/chopperH0824/pageport/releases/tags/v${version}`, {
    headers: {
      Accept: "application/vnd.github+json",
      ...(githubToken ? { Authorization: `Bearer ${githubToken}` } : {})
    }
  });
  if (!response.ok) throw new Error(`GitHub Release 查询失败：${response.status}`);
  const release = await response.json();
  if (release.draft || release.prerelease || release.tag_name !== `v${version}` || !release.published_at) {
    throw new Error("只能同步匹配版本的已发布正式 Release");
  }
  publishedAt = release.published_at;
  assets = ["mac", "windows"].map((id) => {
    const filename = id === "mac" ? `PagePort-${version}-arm64.dmg` : `PagePort-${version}-x64-setup.exe`;
    const asset = release.assets.find((item) => item.name === filename);
    if (!asset || asset.state !== "uploaded" || !asset.size || !/^sha256:[a-f0-9]{64}$/.test(asset.digest)) {
      throw new Error(`正式 Release 缺少有效安装包或摘要：${filename}`);
    }
    return {
      id, os: id === "mac" ? "macOS" : "Windows", arch: id === "mac" ? "arm64" : "x64",
      label: id === "mac" ? "macOS" : "Windows",
      detail: id === "mac" ? "Apple Silicon · macOS 13+" : "Windows 10/11 x64",
      filename,
      latestAlias: id === "mac" ? "PagePort-latest-arm64.dmg" : "PagePort-latest-x64-setup.exe",
      sizeBytes: asset.size, sizeFormatted: `${(asset.size / (1024 * 1024)).toFixed(1)} MB`,
      sha256: asset.digest.slice(7),
      directDownloadUrl: `/downloads/${filename}`, versionedDownloadUrl: `/downloads/${filename}`,
      githubDownloadUrl: asset.browser_download_url
    };
  });
  gateways = ["mac", "windows"].map((id) => {
    const filename = id === "mac" ? `PagePort-${version}-arm64-gateway.zip` : `PagePort-${version}-x64-gateway.zip`;
    const asset = release.assets.find((item) => item.name === filename);
    if (!asset || asset.state !== "uploaded" || !asset.size || !/^sha256:[a-f0-9]{64}$/.test(asset.digest)) {
      throw new Error(`正式 Release 缺少有效免安装包或摘要：${filename}`);
    }
    return {
      id, os: id === "mac" ? "macOS" : "Windows", arch: id === "mac" ? "arm64" : "x64",
      label: id === "mac" ? "macOS" : "Windows", detail: id === "mac" ? "Apple Silicon · macOS 13+" : "Windows 10/11 x64",
      filename, latestAlias: id === "mac" ? "PagePort-latest-arm64-gateway.zip" : "PagePort-latest-x64-gateway.zip",
      sizeBytes: asset.size, sizeFormatted: `${(asset.size / (1024 * 1024)).toFixed(1)} MB`, sha256: asset.digest.slice(7),
      directDownloadUrl: `/downloads/${filename}`, versionedDownloadUrl: `/downloads/${filename}`, githubDownloadUrl: asset.browser_download_url
    };
  });
}
const hasInstallers = assets.some((item) => item.id === "mac") && assets.some((item) => item.id === "windows");
if (!hasInstallers || gateways.length !== 2) {
  throw new Error(`v${version} 安装包不齐。请先准备安装包，或使用 --github 同步正式 Release。未修改官网。`);
}

if (hasInstallers) {
  const releaseDate = new Date(publishedAt || Math.max(...assets.map((item) => item.mtime.getTime())))
    .toISOString()
    .slice(0, 10);

  const nextMeta = {
    product: "PagePort",
    version,
    releaseDate,
    engine: "Mark 16.22.0 Built-in",
    githubReleaseUrl: `https://github.com/chopperH0824/pageport/releases/tag/v${version}`,
    githubRepoUrl: "https://github.com/chopperH0824/pageport",
    highlights: HIGHLIGHTS,
    assets: assets.map(({ mtime, ...asset }) => {
      void mtime;
      return asset;
    }),
    gateways: gateways.map(({ mtime, ...asset }) => {
      void mtime;
      return asset;
    })
  };

  const jsonText = `${JSON.stringify(nextMeta, null, 2)}\n`;
  fs.mkdirSync(path.dirname(latestJsonPath), { recursive: true });
  fs.writeFileSync(latestJsonPath, jsonText, "utf8");

  const start = "<!-- release-meta:start -->";
  const end = "<!-- release-meta:end -->";
  const block = `${start}\n<script type="application/json" id="release-meta">\n${JSON.stringify(nextMeta, null, 2)}\n</script>\n${end}`;
  let html = fs.readFileSync(indexPath, "utf8");
  if (!html.includes(start) || !html.includes(end)) {
    console.error("site/index.html 缺少 release-meta 标记，未写入页面内嵌版本数据。");
    process.exit(1);
  }
  html = html.replace(new RegExp(`${start}[\\s\\S]*?${end}`), block);
  const $ = load(html);
  $("#nav-version").text(`v${version}`);
  $("#release-box-title").text(`PagePort v${version} 正式版`);
  $("#release-date-badge").text(releaseDate);
  $("#github-release-link").attr("href", nextMeta.githubReleaseUrl);
  $("#release-highlights-list").empty();
  for (const text of HIGHLIGHTS) $("<li>").text(text).appendTo("#release-highlights-list");
  for (const asset of assets) {
    const id = asset.id;
    $(`#download-${id}-meta`).text(`${id === "mac" ? "DMG" : "安装程序"} · v${version} · ${asset.sizeFormatted}`);
    $(`#download-${id}-file, #install-${id === "mac" ? "dmg" : "exe"}-name`).text(asset.filename);
    $(`#package-${id}-file`).text(`${asset.filename} · ${asset.sizeFormatted}`);
    $(`#sha-${id}-text`).text(`${asset.label} SHA-256: ${asset.sha256.slice(0, 8)}…${asset.sha256.slice(-8)}`);
    $(`#download-${id}, #package-${id}-link`).attr("href", asset.versionedDownloadUrl);
  }
  const gateway = gateways.find(asset => asset.id === "mac");
  $("#download-gateway").attr("href", gateway.versionedDownloadUrl).removeAttr("aria-disabled");
  $("#gateway-file").text(`${gateway.filename} · ${gateway.sizeFormatted}`);
  $("#gateway-sha").text(`macOS SHA-256: ${gateway.sha256.slice(0, 8)}…${gateway.sha256.slice(-8)}`);
  $("#copy-gateway-sha").removeAttr("disabled");
  const primary = assets.find((asset) => asset.id === "mac");
  $("#download-installer").attr("href", primary.versionedDownloadUrl);
  $("#download-meta").text(`DMG · v${version} · ${primary.sizeFormatted}`);
  $("#download-file").text(primary.filename);
  $("#sha-text").text(`macOS SHA-256: ${primary.sha256.slice(0, 8)}…${primary.sha256.slice(-8)}`);
  fs.writeFileSync(indexPath, $.html(), "utf8");

  console.log(`已更新本地下载站版本数据：v${version}`);
  for (const asset of assets) {
    console.log(`  ${asset.label}: ${asset.filename} (${asset.sizeFormatted})`);
    console.log(`  SHA-256: ${asset.sha256}`);
  }
}

const shouldDeploy = process.argv.includes("--deploy");
if (!shouldDeploy) {
  console.log("未连接服务器。需要同步时再显式执行 --deploy。");
  process.exit(0);
}

const sshHost = process.env.PAGEPORT_SSH_HOST;
const remoteRoot = process.env.PAGEPORT_REMOTE_DIR || "/var/www/pageport";
const serverPull = process.env.PAGEPORT_SERVER_PULL === "1";
if (!sshHost || !/^[a-zA-Z0-9_][a-zA-Z0-9_.@-]*$/.test(sshHost)
  || !/^\/[a-zA-Z0-9/_-]+$/.test(remoteRoot)) {
  throw new Error("部署需要有效的 PAGEPORT_SSH_HOST 与绝对远程目录");
}
const shellQuote = value => `'${String(value).replaceAll("'", "'\\''")}'`;
const sshOptions = ["-o", "ConnectTimeout=8"];

// Never publish metadata that refers to files absent from the deployment.
if (!serverPull) {
  for (const asset of [...assets, ...gateways]) {
    const local = path.join(releaseDir, asset.filename);
    if (!fs.existsSync(local) || fs.statSync(local).size !== asset.sizeBytes
      || crypto.createHash("sha256").update(fs.readFileSync(local)).digest("hex") !== asset.sha256) {
      throw new Error(`部署前必须备齐并校验安装包：${asset.filename}`);
    }
  }
}
console.log(`正在同步官网与安装包到 ${sshHost}:${remoteRoot} ...`);
execFileSync("ssh", [...sshOptions, sshHost, `mkdir -p ${remoteRoot}/downloads ${remoteRoot}/assets`], {
  stdio: "inherit"
});
const publishAssets = hasInstallers ? [...assets, ...gateways] : [];
for (const asset of publishAssets) {
  const remoteFile = `${remoteRoot}/downloads/${asset.filename}`;
  if (serverPull) {
    const partial = `${remoteFile}.partial`;
    const command = [
      "set -eu",
      `curl -L --fail --retry 3 --silent --show-error ${shellQuote(asset.githubDownloadUrl)} -o ${shellQuote(partial)}`,
      `test \"$(stat -c %s ${shellQuote(partial)})\" = ${shellQuote(asset.sizeBytes)}`,
      `test \"$(sha256sum ${shellQuote(partial)} | awk '{print $1}')\" = ${shellQuote(asset.sha256)}`,
      `mv -f ${shellQuote(partial)} ${shellQuote(remoteFile)}`
    ].join("; ");
    execFileSync("ssh", [...sshOptions, sshHost, command], { stdio: "inherit" });
  } else {
    const localFile = path.join(releaseDir, asset.filename);
    execFileSync(
      "rsync",
      ["-avz", "-e", `ssh ${sshOptions.join(" ")}`, localFile, `${sshHost}:${remoteFile}`],
      { stdio: "inherit" }
    );
  }
  const remoteHash = execFileSync("ssh", [...sshOptions, sshHost, `sha256sum ${remoteRoot}/downloads/${asset.filename}`],
    { encoding: "utf8" }).trim().split(/\s+/)[0];
  if (remoteHash !== asset.sha256) throw new Error(`服务器安装包摘要不一致：${asset.filename}`);
  execFileSync(
    "ssh",
    [
      ...sshOptions,
      sshHost,
      `ln -sfn ${remoteRoot}/downloads/${asset.filename} ${remoteRoot}/downloads/${asset.latestAlias}`
    ],
    { stdio: "inherit" }
  );
}
execFileSync(
  "rsync",
  ["-avz", "-e", `ssh ${sshOptions.join(" ")}`, "--exclude=.DS_Store", `${siteDir}/`, `${sshHost}:${remoteRoot}/`],
  { stdio: "inherit" }
);
console.log("下载站同步完成：https://pageport.chopperh.me");
