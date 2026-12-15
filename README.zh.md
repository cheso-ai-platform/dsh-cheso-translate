# Cheso 文件翻译

在 DeepSeek Harness 对话里基于 Cheso 翻译 PDF、图片、HTML 和 Markdown。完成后可在右侧栏预览，下载译文。

| 类型 | 扩展名 |
| --- | --- |
| PDF | `.pdf` |
| 图片 | `.png`、`.jpg`、`.jpeg`、`.webp` |
| HTML | `.html`、`.htm` |
| Markdown | `.md`、`.markdown` |

## 本地安装

在本目录打包，再把安装包加入 DSH 的 Web profile。

```sh
npm ci
npm pack
dsh plugin --profile web add "$PWD/dsh-cheso-translate-0.1.0.tgz"
```

安装后启动或刷新 DSH。附上一份文件并指定目标语言，例如：

- 「用 Cheso 把这份英文论文翻成中文」
- 「把附件里的产品介绍 Markdown 翻成日语」
- 「用 Cheso 把这张截图里的英文翻成中文」

如果需要登录，按卡片打开 Cheso 完成授权，回到 DSH 点击「我已授权」，然后说「继续刚才的翻译」。已有同站点的 Cheso Design 授权时，翻译插件可使用 DSH 中的同一份站点授权。

也可指定一个本地文件。对于未附加到对话的本地路径，DSH 会在上传前确认文件和目标站点。源语言默认自动识别。

一条消息可以附多份文件。每个 Cheso 站点下的每个账号最多有两个未结束的任务，其余文件先在本机排队，卡片显示「等待提交」。有空余名额后，DSH 会自动按入队顺序提交。切换账号会暂停旧账号的队列，切回后继续。

等待提交或进行中的任务可以点卡片上的「取消」，也可以在原对话里说「取消翻译 report.pdf」。DSH 会移除还在等待的请求，已提交的任务则交给 Cheso 取消。

如果卡片显示提交结果未确认，请在 Cheso 核对。找到对应任务后，在卡片上填入任务 ID 进行关联。确认 Cheso 没有创建对应任务时，可以在卡片上释放名额。

## 开发

```sh
npm run typecheck
npm test
```

## 发布 npm 包

在 npm 的 Trusted Publishing 设置中，选择 GitHub Actions，将组织填为 `cheso-ai-platform`、仓库填为 `dsh-cheso-translate`、Workflow filename 填为 `publish.yml`，Environment name 留空，并勾选 **Allow npm publish**。

在要发布的提交上创建并推送一个尚未发布过的 `v<版本>` tag。GitHub Actions 会使用 tag 中的版本构建、测试并发布 npm 包。例如，`v0.1.1` 发布到 `latest`，`v0.1.1-rc.0` 发布到 `next`。
