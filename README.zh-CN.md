# DSH Knowledge

在文档库中检索资料，核对回答中的引用，并在原文页面上查看对应段落。可在 DeepSeek Harness 中使用完整插件，也可单独运行知识库服务，或让多个聊天实例连接同一索引服务。

[发布说明](./docs/releases/v3.0.0-rc.2.md) · [架构](./docs/architecture.md) · [检索指南](./docs/search-guide.md) · [运维手册](./docs/it-runbook.md) · [English](./README.md)

扫描版 PDF 可选用 CPU OCR。在索引服务器上安装 `pdftoppm`、Tesseract 及英文语言包后，启用 `ocrCpuFallback`。当 Ovis 不可用或 GPU 剩余显存低于 `ocrMinFreeGpuMiB`（默认 4096 MiB）时，系统会使用 CPU 识别。识别内容较少的页面可能需要额外识别一次。

## 本地试用

请从此分支的源码构建 RC2。[已发布的安装包](https://github.com/averyjohnkucan-arch/dsh-knowledge/releases) 可能是较早的版本。

使用 Node.js 24.9 或更高的 24.x 版本和 pnpm 11.7.0。首次安装需要联网下载锁定的依赖。演示使用三份临时 PDF 和关键词检索，无需 GPU、模型或 Harness 账户。

```sh
git clone --branch main https://github.com/averyjohnkucan-arch/dsh-knowledge.git
cd dsh-knowledge
pnpm install --frozen-lockfile
pnpm run build:server
node deploy/demo.mjs
```

打开终端显示的本机网址。在召回测试中输入 **When can the Aster site open?** 打开 Commissioning.pdf，对照提取文本和原始页面，再核对交接文件和许可文件。5 月 10 日交接后需等待三天，许可于 2026 年 5 月 16 日生效，因此最早开放日期为 5 月 16 日。生成回答还需配置模型。

按 Ctrl+C 结束演示并删除临时数据。持久化部署请参阅[部署指南](https://github.com/averyjohnkucan-arch/dsh-knowledge/blob/main/deploy/README.md)。

## 选择部署方式

完整插件和独立索引服务默认使用本地管理员密码。首次设置时请直接在本机连接，并使用服务日志中的一次性令牌。升级旧配置时，请检查是否显式设置了 `authMode: none`。使用反向代理前必须切换到 `local` 或 `ad`。

| 方式 | 说明 |
| --- | --- |
| 完整插件 | 在同一个 Harness 配置中运行索引、检索工具和管理面板。 |
| 独立服务 | 由知识库服务保存文档、维护索引并提供网页。 |
| 分离部署 | 聊天端使用桥接插件访问共享索引，推理服务可以在其他机器上运行。 |

从源码构建完整插件后，在独立的 DeepSeek Harness `0.2.2-rc.5` Web 配置中[设置构建权限](./docs/USAGE.md#12-create-the-profile-and-write-the-build-policy)，再安装本地压缩包。

```sh
node scripts/verify-package.mjs --output ./dsh-knowledge-3.0.0-rc.2.tgz
dsh plugin --profile web add ./dsh-knowledge-3.0.0-rc.2.tgz
```

重启 Harness 并打开侧边栏中的知识库。分离部署时，聊天端应改用桥接包。两个包使用同一个插件 ID。升级前请备份数据，并先用新配置进行验证。

完整的变更说明请参阅 [v3.0.0-rc.2 发布说明](./docs/releases/v3.0.0-rc.2.md) 与 [CHANGELOG.md](./CHANGELOG.md)。

[检索指南](./docs/search-guide.md) · [使用说明](./docs/USAGE.md) · [部署与运维](./docs/it-runbook.md) · [贡献指南](./CONTRIBUTING.md) · [许可证](./LICENSE)

本项目基于 [Soren-ABT/dsh-knowledge](https://github.com/Soren-ABT/dsh-knowledge)，与 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 配合使用。
