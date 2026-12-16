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

You can attach multiple files in one message. In the current DSH process, each account on each Cheso site can occupy up to two submission slots. Additional files wait in memory. Each card shows **Waiting to submit** and a **Cancel** button. When a slot opens, DSH automatically submits the next file in queue order. The same card then shows translation progress. The original account’s queue pauses when you switch accounts and resumes when you switch back.

Refreshing the page keeps the queue available. Restarting DSH clears it. The original tool result contains the ID for immediate submissions. On hosts with the DSH background job service, the original session also records delayed job IDs, final status, failure codes and translated file metadata. Reopening the chat shows completed, failed and canceled cards immediately. For older records missing file metadata, the card retrieves it from Cheso in the background. The plugin requests preview and download links when you click the corresponding button. The plugin writes no separate queue file and uses no browser local storage for cards.

If a translation fails for lack of credits, the card shows the Cheso account used for the task and a **Top up** link. The session saves the display name with email addresses and phone numbers partially masked. If no username is available, the card shows only the last four characters of the user ID. Check the account signed in to your browser before paying.

If DSH exits before a submission or stops between Cheso accepting it and DSH saving its ID, the card shows **Check submission status**. Check Cheso for a matching job before submitting again.

For a waiting or active translation, select **Cancel** on its card or say “Cancel the translation of `report.pdf`” in the original conversation. DSH removes waiting requests from its local queue and asks Cheso to cancel submitted jobs.

If you interrupt the conversation during submission, reopen the original chat while DSH is still running. The plugin will try to recover the card from memory. If submission is unconfirmed, check Cheso for the job. Enter its job ID on the card to link it, or release the slot once you confirm that Cheso did not create a matching job. The plugin never automatically resends an unconfirmed request.

If Cheso denies access or status checks repeatedly fail, automatic checks stop and the job keeps its slot. Once access is restored, select **Refresh status** on the original card. The queue can submit the next file once the job is confirmed to have ended.

## Development

`MAX_CONCURRENT_TRANSLATIONS` in [src/queue.ts](src/queue.ts) controls the per-account translation limit and defaults to 2. DSH also applies its own background job limit.

```sh
npm run typecheck
npm test
```

## Publish to npm

In npm Trusted Publishing, select GitHub Actions. Set the organization to `cheso-ai-platform`, the repository to `dsh-cheso-translate`, and the workflow filename to `publish.yml`. Leave the environment name empty and enable **Allow npm publish**.

Create and push a `v<version>` tag for an unpublished version on the commit you want to release. GitHub Actions uses the version from the tag to build, test, and publish the package. For example, `v0.1.1` publishes to `latest` and `v0.1.1-rc.0` publishes to `next`.
