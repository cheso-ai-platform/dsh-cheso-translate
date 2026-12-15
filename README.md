# Cheso File Translator

Translate PDF files, images, HTML and Markdown with Cheso in DeepSeek Harness conversations. When a translation is ready, you can preview it in the right sidebar or download it.

| Format | Extensions |
| --- | --- |
| PDF | `.pdf` |
| Image | `.png`, `.jpg`, `.jpeg`, `.webp` |
| HTML | `.html`, `.htm` |
| Markdown | `.md`, `.markdown` |

## Local installation

From this directory, build the package and install it in the DSH Web profile.

```sh
npm ci
npm pack
dsh plugin --profile web add "$PWD/dsh-cheso-translate-0.1.0.tgz"
```

Start or refresh DSH after installation. Attach a file and specify the target language in your request.

- “Use Cheso to translate this English paper into Chinese.”
- “Translate the attached Markdown product overview into Japanese.”
- “Use Cheso to translate the English text in this screenshot into Chinese.”

If sign-in is required, open Cheso from the card and complete authorization. Return to DSH, select **I’ve authorized**, then ask it to continue the translation. The plugin can reuse Cheso Design’s existing DSH authorization for the same Cheso site.

You can also specify a local file path. For a local file without an attachment, DSH asks you to confirm the file and destination site before uploading. The source language is detected automatically by default.

You can attach multiple files in one message. DSH allows up to two unfinished jobs per account on each Cheso site. Additional files wait in a local queue, and their cards show **Waiting to submit**. When a slot opens, DSH automatically submits the next file in queue order. The original account’s queue pauses when you switch accounts and resumes when you switch back.

For a waiting or active translation, select **Cancel** on its card or say “Cancel the translation of `report.pdf`” in the original conversation. DSH removes waiting requests from its local queue and asks Cheso to cancel submitted jobs.

If the card shows that submission is unconfirmed, check Cheso for the job. If you find it, enter its job ID on the card to link it. If you confirm that Cheso did not create a matching job, you can release its slot from the card.

## Development

```sh
npm run typecheck
npm test
```

## Publish to npm

In npm Trusted Publishing, select GitHub Actions. Set the organization to `cheso-ai-platform`, the repository to `dsh-cheso-translate`, and the workflow filename to `publish.yml`. Leave the environment name empty and enable **Allow npm publish**.

Create and push a `v<version>` tag for an unpublished version on the commit you want to release. GitHub Actions uses the version from the tag to build, test, and publish the package. For example, `v0.1.1` publishes to `latest` and `v0.1.1-rc.0` publishes to `next`.
