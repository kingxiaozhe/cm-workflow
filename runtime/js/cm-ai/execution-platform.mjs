// Admission policy only, not evidence of native platform validation.
// Both targets require POSIX locks, no-follow opens and file/directory fsync.
// Keep this free of node:sqlite so CLI entrypoints can reject older Node first.
export function isSupportedExecutionPlatform(platform=process.platform,nodeVersion=process.versions.node) {
  const [major,minor]=nodeVersion.split('.').map(Number);
  return ['darwin','linux'].includes(platform) && (major>24 || (major===24 && minor>=14));
}
// Operator text for the refusal above: which node was actually found, and where (MGT user report,
// 2026-12: a version-manager shim resolved an older node and the bare code did not say so).
export function unsupportedExecutionPlatformReason({platform=process.platform,nodeVersion=process.versions.node,execPath=process.execPath}={}) {
  return `需要 macOS 或 Linux，且 Node.js 24.14 或更高版本；当前找到的是 Node.js v${nodeVersion}（${execPath}），平台 ${platform}。`
    +'版本过低时，改用 24.14 或更高版本的 node 启动同一命令。';
}
