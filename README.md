# Cheso File Translator

Cheso File Translator supports research papers, PDFs, images, HTML, Markdown, and other formats. Once the translation is ready, you can preview it in the right sidebar and download the translated file.

Translations use credits and require you to sign in and authorize the plugin on [Cheso](https://cheso.ai).

| Format | Extensions |
| --- | --- |
| PDF | `.pdf` |
| Image | `.png`, `.jpg`, `.jpeg`, `.webp` |
| HTML | `.html`, `.htm` |
| Markdown | `.md`, `.markdown` |

## Local installation

Package the plugin from this directory and install it in the DSH Web profile.

```sh
npm ci
npm pack
dsh plugin --profile web add "$PWD/dsh-cheso-translate-0.1.0.tgz"
```

Start or refresh DSH after installation. Attach a file or paste a paper link and ask for a translation.

- “Please translate this paper `https://arxiv.org/abs/<paper-id>`.”
- “Translate the product overview in the attached Markdown file into Japanese.”
- “Translate the English text in this screenshot into Chinese.”

## Development

```sh
npm run typecheck
npm test
```
