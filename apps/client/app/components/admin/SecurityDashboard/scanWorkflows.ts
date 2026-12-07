// The website scan runs as a GitHub Actions workflow of the public repository, and a run is
// started from the workflow's own page. The file name must match .github/workflows.
const WORKFLOWS_URL = 'https://github.com/Bike4Mind/bike4mind/actions/workflows';

export const SCAN_WORKFLOW_URLS = {
  web: `${WORKFLOWS_URL}/website-owasp-zap.yml`,
} as const;
