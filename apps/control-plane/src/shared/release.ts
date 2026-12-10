/** Agent 最新发布附件的下载地址前缀（GitHub Releases），包含压缩包、SHA256SUMS、manifest.json 与 install.sh */
export const AGENT_RELEASE_BASE = "https://github.com/Jazee6/air-node/releases/latest/download";

/** 节点安装脚本随 Release 发布，控制面自身不对外提供脚本 */
export const INSTALL_SCRIPT_URL = `${AGENT_RELEASE_BASE}/install.sh`;
