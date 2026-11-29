const owner = 'Bike4Mind';
const repo = 'bike4mind';

async function deployed(github, ref) {
  const { data: st } = await github.rest.repos.getCombinedStatusForRef({ owner, repo, ref });
  return st.statuses.some(s => s.context === 'staging/deploy' && s.state === 'success');
}

async function newestDeployedSha(github) {
  const { data: commits } = await github.rest.repos.listCommits({ owner, repo, sha: 'main', per_page: 20 });
  for (const commit of commits) {
    if (await deployed(github, commit.sha)) return commit.sha;
  }
}

async function resolve({ github, core, testedSha, statusContext }) {
  if (testedSha && !/^[0-9a-f]{40}$/.test(testedSha)) {
    core.warning(`Given SHA is not a 40-character lowercase hex commit; ${statusContext} status will be skipped.`);
    return;
  }
  const newestSha = await newestDeployedSha(github);
  if (!newestSha) {
    core.warning(`No recent main commit has staging/deploy=success; ${statusContext} status will be skipped.`);
    return;
  }
  if (testedSha && testedSha !== newestSha) {
    core.warning(`Given SHA ${testedSha} is not the newest main commit with staging/deploy=success (${newestSha}); ${statusContext} status will be skipped.`);
    return;
  }
  core.setOutput('sha', newestSha);
  core.info(`Tested staging SHA = ${newestSha} (${testedSha ? 'given, matches newest staging/deploy=success' : 'newest with staging/deploy=success'})`);
}

module.exports = { resolve };
