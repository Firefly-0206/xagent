# 发布清单

源码路径请避开 `#` 字符。Windows 上的 Vitest 在含此字符的沙箱路径中可能无法加载测试模块。安装包另行验证，测试目录包含中文和空格。

1. 在干净的源码目录运行 `npm ci` 和 `npm run release:check`。脚本检查类型、单元测试、模拟压力、锁文件版本、包内容和安装后的命令。安装生产依赖需要访问 npm 或使用本地缓存。
2. 在 GitHub 确认同一提交的全部 CI 任务通过。Windows、macOS 和 Linux 测试 Node 24，Linux 另测 Node 20、22、26。只取同一次 Linux Node 24 构建的 `xagent-candidate` 中的安装包和校验文件。
3. 将与 package.json 版本一致的 vX.Y.Z 标签推送到已验证的提交。标签触发的检查全部通过后，GitHub Actions 校验标签、版本和更新记录，创建 Release，上传 `firefly26-xagent-cli-X.Y.Z.tgz` 与 SHA256SUMS。核对后使用同一份安装包发布到 [npm](https://www.npmjs.com/package/@firefly26/xagent-cli)。分支推送只做验证。请将下文的 X.Y.Z 替换为发布版本。
4. 发布后在独立目录验证安装、版本、帮助和更新检查。真实模型调用会使用额度，另行安排。

## 验证与回退

将两个附件放在同一目录。Linux 用 `sha256sum -c SHA256SUMS`，macOS 用 `shasum -a 256 -c SHA256SUMS`。PowerShell 用 `Get-FileHash ./firefly26-xagent-cli-X.Y.Z.tgz -Algorithm SHA256` 对照 SHA256SUMS。校验失败请停止安装。

更新前等待正在运行的任务结束，备份项目、配置、任务和记忆数据，保留当前安装包。出现问题时停止新版本，使用 `npm install -g ./旧版安装包.tgz` 重装已验证版本，核对 `xagent --version`。

卸载 npm 版用 `npm uninstall -g @firefly26/xagent-cli`，卸载 GitHub v1.0.0 原始附件用 `npm uninstall -g xagent-cli`。切换渠道前先卸载已安装的包。卸载不会回退工作区代码或本地任务数据。
