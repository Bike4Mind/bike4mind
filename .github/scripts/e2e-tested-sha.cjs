const owner = 'Bike4Mind';
const repo = 'bike4mind';

async function deployed(github, ref) {
  const { data: st } = await github.rest.repos.getCombinedStatusForRef({ owner, repo, ref });
  return st.statuses.some(s => s.context === 'staging/deploy' && s.state === 'success');
}

async function resolve({ github, core, testedSha, statusContext }) {
  if (testedSha) {
    if (!/^[0-9a-f]{40}$/.test(testedSha)) {
      core.warning(`Given SHA is not a 40-character lowercase hex commit; ${statusContext} status will be skipped.`);
      return;
    }
    if (await deployed(github, testedSha)) {
      core.setOutput('sha', testedSha);
      core.info(`Tested staging SHA = ${testedSha} (given, staging/deploy=success)`);
      return;
    }
    core.warning(`Given SHA ${testedSha} does not have staging/deploy=success; ${statusContext} status will be skipped.`);
    return;
  }
  const { data: commits } = await github.rest.repos.listCommits({ owner, repo, sha: 'main', per_page: 20 });
  for (const c of commits) {
    if (await deployed(github, c.sha)) {
      core.setOutput('sha', c.sha);
      core.info(`Tested staging SHA = ${c.sha} (newest with staging/deploy=success)`);
      return;
    }
  }
  core.warning(`No recent main commit has staging/deploy=success; ${statusContext} status will be skipped.`);
}

module.exports = { resolve };
