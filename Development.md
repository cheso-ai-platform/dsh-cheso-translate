## 开发

```sh
npm run typecheck
npm test
```

## 发布 npm 包

在 npm 的 Trusted Publishing 设置中，选择 GitHub Actions，将组织填为 `cheso-ai-platform`、仓库填为 `dsh-cheso-translate`、Workflow filename 填为 `publish.yml`，Environment name 留空，并勾选 **Allow npm publish**。

在要发布的提交上创建并推送一个尚未发布过的 `v<版本>` tag。GitHub Actions 会使用 tag 中的版本构建、测试并发布 npm 包。例如，`v0.1.1` 发布到 `latest`，`v0.1.1-rc.0` 发布到 `next`。
