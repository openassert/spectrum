# Releasing

For maintainers. A release puts six packages on npm: `@openassert/spectrum`, and one package with the binary for each
platform. The version is the same for all of them.

Two steps protect a release. The workflow uploads the packages to npm's
[staging area](https://docs.npmjs.com/staged-publishing), where nobody can install them. They become public when a maintainer
approves them on npmjs.com with two-factor authentication.

## Every release

1. Set the version, commit it and push to `main`:

   ```sh
   pnpm set-version 0.1.0
   ```

2. Wait until *CI* has passed for that commit.
3. On GitHub, open **Actions → Build all platforms → Run workflow**. It builds the packages and installs them on every
   platform. If a platform fails or gets no machine, use **Re-run failed jobs**.
4. Open **Actions → Publish to npm → Run workflow** and leave **Dry run** checked. The log lists the content of each package.
   A line `This command requires you to be logged in` means that npm does not trust the workflow yet, see
   [First release](#first-release).
5. Run the same workflow again without **Dry run**.
6. On npmjs.com, open the staged packages and approve the five platform packages. Approve `@openassert/spectrum` last, because
   an installation without its platform package has no binary.
7. Install the new version in an empty project and run a test.
8. Create the tag and the release on GitHub:

   ```sh
   gh release create v0.1.0 --generate-notes
   ```

`main` must not change between steps 3 and 5, because the packages are looked up by commit.

A version like `0.1.0-beta.1` gets the npm tag `next`, so that nobody installs it without asking for it.

## First release

npm only trusts a workflow for packages that already exist. The first version is therefore uploaded from your own computer.

1. Make the repository public first. The images on the npm page come from it.
2. Turn on two-factor authentication for your npm account.
3. Do steps 1 to 4 of [Every release](#every-release). The line about being logged in is expected this time.
4. Download the packages that the build made, and upload them. The first command prints the number of the build for your
   commit, which goes into the second one:

   ```sh
   gh run list --workflow build.yml --commit "$(git rev-parse HEAD)" --status success
   rm -rf npm && gh run download <number> --name npm-packages --dir npm
   npm login
   node scripts/publish.mjs
   node scripts/publish.mjs --stage
   ```

5. Continue with steps 6 to 8. npm also shows a version `0.0.0-stage` for each package. It is an empty placeholder.
6. Let npm trust the workflow, so that later releases need no login on your computer. This allows it to upload to the staging
   area, and not to publish:

   ```sh
   for package in spectrum spectrum-linux-x64 spectrum-linux-arm64 spectrum-darwin-arm64 spectrum-darwin-x64 spectrum-win32-x64; do
     npm trust github "@openassert/$package" --repo openassert/spectrum --file publish.yml --allow-stage-publish --yes
     sleep 2
   done
   ```

7. Run **Publish to npm** again with **Dry run** checked. Use the same commit you released. The workflow should report
   that all six packages are already published. This lets npm check the workflow's identity for each package without
   uploading anything. On npmjs.com, check that **Settings → Trusted Publisher** shows **Valid** for each package.
8. In the settings of each package on npmjs.com, choose **Require two-factor authentication and disallow tokens**.

## When something is wrong

**Before the approval:** reject the staged packages on npmjs.com. Nobody has seen them.

**After the approval:** a published version can never be replaced, and its number can never be used again. Fix the problem and
release the next version. Until that is out:

- Send new installations back to the last good version:

  ```sh
  npm dist-tag add @openassert/spectrum@<good version> latest
  ```

- Warn everyone who installs the bad one:

  ```sh
  npm deprecate @openassert/spectrum@<bad version> "Broken, use <good version>"
  ```

Both are only needed for `@openassert/spectrum`, because it asks for the platform packages of its own version. An empty
message removes the warning again.

**If it must disappear**, for example because it contains a secret: `npm unpublish @openassert/spectrum@<bad version>`, then the
same for the platform packages. npm allows this for 72 hours, and later only for packages that hardly anyone uses. Removing
all versions of a package blocks its name for 24 hours. Replace the secret in any case, because others may have a copy.
