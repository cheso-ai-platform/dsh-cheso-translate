# Cheso 文件翻译

Cheso 文件翻译工具，支持论文翻译、pdf翻译、图片翻译 和 HTML、Markdown 等文件翻译。完成后可在右侧栏预览，下载译文。

翻译需要登录并授权 [Cheso](https://cheso.ai) 平台身份，需要消耗积分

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

安装后启动或刷新 DSH。附上文件或贴出论文链接，然后提出翻译请求。

- 「帮我翻译这个论文 `https://arxiv.org/abs/<论文编号>`」
- 「把附件里的产品介绍 Markdown 翻成日语」
- 「把这张截图里的英文翻成中文」
