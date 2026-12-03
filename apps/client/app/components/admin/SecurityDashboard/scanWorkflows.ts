// The website and Prowler scans run as GitHub Actions workflows of the public repository, and a
// run is started from the workflow's own page. The file names must match .github/workflows.
const WORKFLOWS_URL = 'https://github.com/Bike4Mind/bike4mind/actions/workflows';

export const SCAN_WORKFLOW_URLS = {
  web: `${WORKFLOWS_URL}/website-owasp-zap.yml`,
  prowler: `${WORKFLOWS_URL}/prowler-only.yml`,
} as const;
