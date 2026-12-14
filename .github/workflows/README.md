# GitHub Actions Workflows

This directory contains automated workflows for the lumina5 repository. This document provides an overview of key workflows and their behavior in fork repositories.

## What's New Modal Generation

This used to run as scheduled GitHub Actions workflows (`generate-whats-new-modal-staging.yml`,
`generate-whats-new-modal-production.yml`, `generate-whats-new-modal-reusable.yml`), which have
since been removed, and so has the daily SST cron that replaced them. Release notes are now
generated per production release: `prod-release.yml` enqueues a job with
`packages/scripts/src/releaseNotes/releaseNotesEnqueue.ts`, handled by
`apps/workers/src/queueHandlers/releaseNotes.ts`.

## Fork Behavior

### Why Workflows Don't Run in Forks

Many workflows in this repository include a repository check (`github.repository == 'MillionOnMars/lumina5'`) that prevents execution in fork repositories. This is intentional and serves several purposes:

1. **Prevents Duplicate Modals**: Forks shouldn't send modal notifications to production SQS queues
2. **Avoids AWS Costs**: Prevents unauthorized AWS API calls from fork repositories
3. **Security**: Protects production infrastructure from accidental or malicious use
4. **Separation of Concerns**: Forks can maintain their own deployment infrastructure

### Workflows with Fork Protection

The following workflows include repository checks and will not execute in forks:

- ✅ **Security Scans** (`security-scan.yml`)
- ✅ **Package Publishing** (`release.yaml`)
- ✅ **Fork Sync Operations** (`fork-sync.yml`)

### For Fork Owners

If you maintain a fork of lumina5, these workflow files will be synced to your fork but **will not execute automatically**. This is by design.

#### To Enable Workflows in Your Fork

If you want to enable these workflows in your fork, you'll need to:

1. **Update Repository Check**: In each workflow file, find the line:
   ```yaml
   if: github.repository == 'MillionOnMars/lumina5'
   ```
   And change it to match your fork:
   ```yaml
   if: github.repository == 'YourUsername/lumina5'
   ```

2. **Configure AWS Resources**: Set up your own AWS infrastructure:
   - Create SQS queue for modal generation
   - Create Lambda function for processing
   - Create IAM user with appropriate permissions

3. **Add GitHub Secrets**: Configure the required secrets in your fork:
   - `Settings` → `Secrets and variables` → `Actions`
   - Add `WHATS_NEW_AWS_ACCESS_KEY_ID`
   - Add `WHATS_NEW_AWS_SECRET_ACCESS_KEY`
   - Add `WHATS_NEW_QUEUE_URL`

4. **Test Thoroughly**: Use the `workflow_dispatch` trigger to test manually before enabling scheduled runs

### Workflow Visibility

Even though workflows don't execute in forks, they remain visible in the Actions tab with a "skipped" status. This is normal GitHub Actions behavior.

## Troubleshooting

### Workflow Not Running in Main Repository

1. **Check Repository Protection**: Verify `github.repository` check is correct
2. **Verify Secrets**: Ensure all required GitHub Secrets are configured
3. **Check Cron Schedule**: Confirm workflow schedule is active (not commented out)
4. **Review Logs**: Check CloudWatch logs for Lambda errors

### Workflow Running When It Shouldn't

1. **Verify Repository Check**: Confirm the `if` condition is present and correct
2. **Check Branch**: Ensure you're on the expected branch
3. **Review Recent Commits**: Check if repository check was accidentally modified

## Additional Resources

- [GitHub Actions Documentation](https://docs.github.com/en/actions)

## Support

For questions or issues with workflows:
- Open an issue in the main repository
- Contact the platform team
- Review CloudWatch logs for detailed error messages
