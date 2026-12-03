import {
  IAuthFailLogDocument,
  type ISecurityFindingDocument,
  type ISecurityFindingRunDocument,
} from '@bike4mind/database';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { isAxiosError } from 'axios';
import { api } from '@client/app/contexts/ApiContext';
import { IInternalTeamMemberDocument, type CreateIpBlockRequest, type IpBlockScope } from '@bike4mind/common';
import type {
  IncidentRange,
  IncidentSignals,
  IncidentState,
} from '@bike4mind/server-utils/app/components/admin/SecurityDashboard/incidentTypes';
import type { SignupAnomalySnapshot } from '@bike4mind/server-utils/app/utils/signupAnomaly';

export interface DeploymentInfo {
  stage: string;
  isForkProduction: boolean;
}

/** The stage this deployment runs on, and whether it is a fork's production stage. */
export function useDeploymentInfo(enabled = true) {
  return useQuery({
    queryKey: ['admin', 'deployment-info'],
    queryFn: async () => {
      const { data } = await api.get<DeploymentInfo>('/api/admin/deployment-info');
      return data;
    },
    enabled,
    staleTime: 1000 * 60 * 60, // environment does not change
  });
}

export interface SuspiciousPatternSummary {
  ip?: string;
  attempts: number;
  usernames: string[];
  lastAttempt: string;
  firstAttempt: string;
  riskLevel: string;
}

export type UserSecurityEvent =
  | {
      type: 'failed_login';
      data: IAuthFailLogDocument;
      timestamp: string;
    }
  | {
      type: 'suspicious_pattern';
      data: SuspiciousPatternSummary;
      timestamp: string;
    };

export const USER_RECENT_7D_KEY = ['security', 'user', 'recent', '7d'] as const;
export const BLOCKED_IPS_KEY = ['security', 'blocked-ips'] as const;

type UserRecentEventsData = {
  items: UserSecurityEvent[];
  since: string;
  user: { email: string | null; username: string };
};

export const useGetAllRecentSecurityEvents = () => {
  return useQuery({
    queryKey: USER_RECENT_7D_KEY,
    queryFn: async (): Promise<UserRecentEventsData> => {
      const response = await api.get<UserRecentEventsData>('/api/security/user-recent?limit=50&hours=168');
      return response.data;
    },
    select: data => ({ items: data.items, since: data.since }),
  });
};

// Blocked IPs
export type BlockedIPItem = {
  _id: string;
  /** A bare address or a CIDR range. */
  ip: string;
  /** Absent on rows written before scopes, which were all login lockouts. */
  scope?: IpBlockScope;
  reason?: string;
  source?: 'auto' | 'manual';
  blockedAt: string;
  expiresAt: string;
  blockedByName?: string;
};

export const useGetBlockedIPs = () => {
  return useQuery({
    queryKey: BLOCKED_IPS_KEY,
    queryFn: async () => {
      const res = await api.get<{ items: BlockedIPItem[] }>('/api/security/blocked-ips?limit=50');
      return res.data.items;
    },
  });
};

export const useBlockIP = () => {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (request: CreateIpBlockRequest) => {
      const res = await api.post<{ item: BlockedIPItem; alreadyBlocked: boolean; extended: boolean }>(
        '/api/security/blocked-ips',
        request
      );
      return res.data;
    },
    onSuccess: () => queryClient.invalidateQueries({ queryKey: BLOCKED_IPS_KEY }),
  });
};

export const useUnblockIP = () => {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ id, reason }: { id: string; reason: string }) => {
      await api.delete('/api/security/blocked-ips', { data: { id, reason } });
    },
    onSuccess: () => queryClient.invalidateQueries({ queryKey: BLOCKED_IPS_KEY }),
  });
};

// API Usage Monitoring
export interface ApiKeyUsageItem {
  id: string;
  name: string;
  status: string;
  createdAt: Date;
  lastUsedAt?: Date;
  expiresAt?: Date;
  rateLimit: {
    requestsPerMinute: number;
    requestsPerDay: number;
  };
  /** Live usage from the rate-limit cache counters (source of truth); resets are epoch seconds. */
  liveUsage: {
    minute: number;
    day: number;
    minuteResetAt?: number;
    dayResetAt?: number;
  };
  metadata?: {
    baseline?: {
      avgRequestsPerHour: number;
      avgRequestsPerDay: number;
      commonIPs: string[];
      commonEndpoints: string[];
      avgResponseTime: number;
      peakHours: number[];
      lastCalculatedAt: Date;
    };
  };
  alerts: Array<{
    id: string;
    alertType: 'high_rate' | 'new_ip' | 'unusual_pattern';
    message: string;
    detectedAt: Date;
    metadata?: {
      currentRate?: number;
      baselineRate?: number;
      ipAddress?: string;
      endpoint?: string;
    };
  }>;
}

export const API_USAGE_QUERY_KEY = ['admin', 'security', 'api-usage'] as const;

export const useGetApiUsage = (options?: { refetchInterval?: number }) => {
  return useQuery<ApiKeyUsageItem[]>({
    queryKey: API_USAGE_QUERY_KEY,
    queryFn: async () => {
      const res = await api.get<{ items: ApiKeyUsageItem[] }>('/api/security/api-usage');
      return res.data.items;
    },
    refetchInterval: query => (query.state.status === 'error' ? false : (options?.refetchInterval ?? false)),
  });
};

// Security Dashboard (Admin)
export type SecurityCheckStatus = 'pass' | 'warning' | 'fail' | 'disabled';

export type SecurityCheckId = 'web' | 'cloud';

export interface SecurityCheckSummary {
  id: SecurityCheckId;
  label: string;
  status: SecurityCheckStatus;
  enabled: boolean;
  score: number | null; // 0-100, higher is better
  summary: string;
  severityCounts: {
    critical: number;
    high: number;
    medium: number;
    low: number;
  };
  lastCheckedAt: string | null;
}

export interface SecurityDashboardOverview {
  overallScore: number;
  totalChecks: number;
  passedChecks: number;
  lastUpdated: string;
  nextScanInMinutes: number | null;
  checks: SecurityCheckSummary[];
}

export interface SecurityDashboardFinding {
  id: string;
  title: string;
  severity: 'low' | 'medium' | 'high' | 'critical';
  description: string;
  recommendation?: string;
  documentationUrl?: string;
}

export interface SecurityDashboardWebSnapshot {
  stage: string;
  scanType: 'web' | 'web-owasp';
  targetUrl: string;
  status: SecurityCheckStatus;
  score: number;
  summary: string;
  findings: SecurityDashboardFinding[];
  checkedAt: string;
}

export const useSecurityDashboardOverview = () => {
  return useQuery<SecurityDashboardOverview>({
    queryKey: ['admin', 'security-dashboard', 'overview'],
    queryFn: async () => {
      const res = await api.get<SecurityDashboardOverview>('/api/admin/security-dashboard/overview');
      return res.data;
    },
    staleTime: 5 * 60 * 1000, // 5 minutes
    refetchOnWindowFocus: true,
    refetchOnReconnect: true,
    refetchOnMount: true,
  });
};

export const useSecurityDashboardWeb = () => {
  return useQuery<SecurityDashboardWebSnapshot>({
    queryKey: ['admin', 'security-dashboard', 'web'],
    queryFn: async () => {
      const res = await api.get<SecurityDashboardWebSnapshot>('/api/admin/security-dashboard/web');
      return res.data;
    },
    staleTime: 5 * 60 * 1000, // 5 minutes
    refetchOnWindowFocus: true,
    refetchOnReconnect: true,
    refetchOnMount: true,
  });
};

export interface RunSecurityScanResponse {
  canRun: boolean;
  queued?: boolean;
  reason?: string;
  hoursRemaining?: number;
}

export const useRunWebSecurityScan = () => {
  const queryClient = useQueryClient();

  return useMutation<RunSecurityScanResponse>({
    mutationFn: async () => {
      const res = await api.post<RunSecurityScanResponse>('/api/admin/security-dashboard/web');
      return res.data;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['admin', 'security-dashboard', 'overview'] });
      queryClient.invalidateQueries({ queryKey: ['admin', 'security-dashboard', 'web'] });
    },
  });
};

export interface SecurityDashboardCloudSnapshot {
  stage: string;
  scanType: 'cloud';
  targetUrl: string;
  status: SecurityCheckStatus; // 'pass' | 'warning' | 'fail'
  score: number;
  summary: string;
  findings: Array<{
    id: string;
    title: string;
    severity: 'critical' | 'high' | 'medium' | 'low';
    description: string;
    recommendation?: string;
    documentationUrl?: string;
  }>;
  checkedAt: string;
}

export interface SecurityDashboardProwlerSnapshot {
  stage: string;
  scanType: 'cloud-prowler';
  targetUrl: string;
  status: SecurityCheckStatus;
  score: number;
  summary: string;
  findings: Array<{
    id: string;
    title: string;
    severity: 'critical' | 'high' | 'medium' | 'low';
    description: string;
    recommendation?: string;
    documentationUrl?: string;
    metadata?: {
      region?: string;
      resourceArn?: string;
    };
  }>;
  checkedAt: string;
}

export type WafTrafficRange = '1h' | '24h' | '7d';

export interface WafCustomRange {
  start: string;
  end: string;
}

export type WafRangeInput = WafTrafficRange | WafCustomRange;

/** Converts a WafRangeInput to a stable string key (for React Query). */
function rangeToQueryKey(range: WafRangeInput): string {
  if (typeof range === 'object') return `custom#${range.start}#${range.end}`;
  return range;
}

/** Converts a WafRangeInput to API query params. */
function rangeToApiParams(range: WafRangeInput): Record<string, string> {
  if (typeof range === 'object') return { range: 'custom', start: range.start, end: range.end };
  return { range };
}

export interface SecurityDashboardWafTrafficOverview {
  enabled: boolean;
  stage: string;
  range: WafRangeInput;
  period: '1m' | '5m' | '1h';
  checkedAt: string;
  distributionId?: string;
  webAclArn?: string;
  totals?: {
    allowed: number;
    blocked: number;
    counted: number;
    captcha?: number;
    challenge?: number;
    blockRate: number;
  };
  series?: {
    timestamps: string[];
    allowed: number[];
    blocked: number[];
    counted: number[];
    captcha?: number[];
    challenge?: number[];
  };
  topBlockedRules?: Array<{
    ruleName: string;
    blocked: number;
  }>;
  topBlockedRulesSeries?: {
    timestamps: string[];
    series: Array<{
      ruleName: string;
      blocked: number[];
    }>;
  };
}

export interface SecurityDashboardWafLogsInsightsOverview {
  enabled: boolean;
  stage: string;
  range: WafRangeInput;
  checkedAt: string;
  webAclArn?: string;
  logGroupName?: string;
  logGroupRegion?: string;
  trafficCharacteristics?: {
    topBlockedUris: Array<{ name: string; count: number }>;
    topClientIps: Array<{ name: string; count: number }>;
  };
  managedRuleGroups?: {
    rateLimitUsage: {
      limitPerWindow: number;
      windowSecs: number;
      topIps: Array<{ ip: string; uri: string; peakRequests: number }>;
    };
  };
  reason?: 'no-webacl' | 'no-logging-config' | 'no-log-destination' | 'no-data';
}

export const SECURITY_DASHBOARD_CLOUD_QUERY_KEY = ['admin', 'security-dashboard', 'cloud'] as const;

export const useSecurityDashboardCloud = (refetchInterval: number | false = false) => {
  return useQuery<SecurityDashboardCloudSnapshot>({
    queryKey: SECURITY_DASHBOARD_CLOUD_QUERY_KEY,
    queryFn: async () => {
      const res = await api.get<SecurityDashboardCloudSnapshot>('/api/admin/security-dashboard/cloud');
      return res.data;
    },
    refetchInterval,
    staleTime: 5 * 60 * 1000, // 5 minutes
    refetchOnWindowFocus: true,
    refetchOnReconnect: true,
    refetchOnMount: true,
  });
};

export const SECURITY_DASHBOARD_PROWLER_QUERY_KEY = ['admin', 'security-dashboard', 'cloud-prowler'] as const;

export const useSecurityDashboardProwler = () => {
  return useQuery<SecurityDashboardProwlerSnapshot | null>({
    queryKey: SECURITY_DASHBOARD_PROWLER_QUERY_KEY,
    queryFn: async () => {
      const res = await api.get<SecurityDashboardProwlerSnapshot | null>('/api/admin/security-dashboard/cloud-prowler');
      return res.data ?? null;
    },
    staleTime: 10 * 60 * 1000, // 10 minutes - Prowler runs weekly
    refetchOnWindowFocus: false,
    refetchOnReconnect: true,
    refetchOnMount: true,
  });
};

export const useSecurityDashboardWafTraffic = (params: {
  range: WafRangeInput;
  includeRules?: boolean;
  enabled?: boolean;
}) => {
  const includeRules = params.includeRules === true;
  const enabled = params.enabled ?? true;

  return useQuery<SecurityDashboardWafTrafficOverview>({
    queryKey: ['admin', 'security-dashboard', 'waf-traffic', rangeToQueryKey(params.range), includeRules],
    enabled,
    queryFn: async () => {
      const res = await api.get<SecurityDashboardWafTrafficOverview>('/api/admin/security-dashboard/waf-traffic', {
        params: { ...rangeToApiParams(params.range), includeRules: includeRules ? 'true' : 'false' },
      });
      return res.data;
    },
    staleTime: 5 * 60 * 1000, // 5 minutes - aligns with server-side cache TTL
    refetchOnWindowFocus: true,
    refetchOnReconnect: true,
    refetchOnMount: true,
  });
};

export const useSecurityDashboardWafLogsInsights = (params: { range: WafRangeInput; enabled?: boolean }) => {
  const enabled = params.enabled ?? true;

  return useQuery<SecurityDashboardWafLogsInsightsOverview>({
    queryKey: ['admin', 'security-dashboard', 'waf-logs-insights', rangeToQueryKey(params.range)],
    enabled,
    queryFn: async () => {
      const res = await api.get<SecurityDashboardWafLogsInsightsOverview>(
        '/api/admin/security-dashboard/waf-logs-insights',
        {
          params: rangeToApiParams(params.range),
        }
      );
      return res.data;
    },
    staleTime: 5 * 60 * 1000, // 5 minutes - aligns with server-side cache TTL
    refetchOnWindowFocus: true,
    refetchOnReconnect: true,
    refetchOnMount: true,
  });
};

export interface SecurityDashboardWafBlockedRequest {
  timestamp: string;
  action: string;
  terminatingRuleId: string;
  clientIp: string;
  country: string;
  headers: Array<{ name: string; value: string }>;
  uri: string;
  args: string;
  httpVersion: string;
  httpMethod: string;
  requestId: string;
}

export interface SecurityDashboardWafBlockedRequestsResult {
  enabled: boolean;
  stage: string;
  range: WafRangeInput;
  checkedAt: string;
  webAclArn?: string;
  requests: SecurityDashboardWafBlockedRequest[];
  total: number;
  reason?: 'no-webacl' | 'no-logging-config' | 'no-data';
}

export const useSecurityDashboardWafBlockedRequests = (params: { range: WafRangeInput; enabled?: boolean }) => {
  const enabled = params.enabled ?? true;

  return useQuery<SecurityDashboardWafBlockedRequestsResult>({
    queryKey: ['admin', 'security-dashboard', 'waf-blocked-requests', rangeToQueryKey(params.range)],
    enabled,
    queryFn: async () => {
      const res = await api.get<SecurityDashboardWafBlockedRequestsResult>(
        '/api/admin/security-dashboard/waf-blocked-requests',
        { params: rangeToApiParams(params.range) }
      );
      return res.data;
    },
    staleTime: 5 * 60 * 1000, // 5 minutes - aligns with server-side cache TTL
    refetchOnWindowFocus: true,
    refetchOnReconnect: true,
    refetchOnMount: true,
  });
};

export const useRunCloudSecurityScan = () => {
  return useMutation<RunSecurityScanResponse>({
    mutationFn: async () => {
      const res = await api.post<RunSecurityScanResponse>('/api/admin/security-dashboard/cloud');
      return res.data;
    },
  });
};

export const useRunProwlerScan = () => {
  return useMutation<{ queued: boolean; environment: string }>({
    mutationFn: async () => {
      const res = await api.post<{ queued: boolean; environment: string }>(
        '/api/admin/security-dashboard/cloud-prowler'
      );
      return res.data;
    },
    // Prowler results arrive asynchronously (~10 min via GitHub Actions).
    // No automatic invalidation - the user refreshes the Prowler Audit tab
    // when they expect the scan to be complete.
  });
};

export interface IssueFilingRun {
  /** The scan source the findings came from, e.g. 'web-owasp' or 'cloud'. */
  scanSource: string;
  status: 'completed' | 'failed' | 'skipped';
  /** Why a run was skipped. */
  reason?: string;
  dryRun: boolean;
  findingCount: number;
  counts?: {
    created: number;
    updated: number;
    reopened: number;
    closed: number;
    suppressed: number;
    belowThreshold: number;
    overCap: number;
  };
  error?: string;
  startedAt: string;
  durationMs?: number;
}

/** What the issue filing status endpoint answers, served by the package that registers the Issue filing page. */
export interface IssueFilingStatus {
  stage: string;
  enabled: boolean;
  dryRun: boolean;
  severityThreshold: 'critical' | 'high';
  maxIssuesPerScan: number;
  github: {
    connected: boolean;
    repo: string | null;
    /** Null when there is no connection, or when the lookup failed (`checkError`). */
    check: { ok: true } | { ok: false; reason: string } | null;
    checkError?: boolean;
  };
  /** Newest first. */
  recentRuns: IssueFilingRun[];
  /** The newest run of each scan source, newest first. */
  latestRunPerSource: IssueFilingRun[];
}

export const ISSUE_FILING_STATUS_QUERY_KEY = ['admin', 'issue-filing', 'status'] as const;

/** Issue filing status; null when the endpoint is not deployed. Pass whether the Issue filing page is registered. */
export const useIssueFilingStatus = (enabled: boolean) => {
  return useQuery<IssueFilingStatus | null>({
    queryKey: ISSUE_FILING_STATUS_QUERY_KEY,
    queryFn: async () => {
      try {
        return (await api.get<IssueFilingStatus>('/api/premium-sentinel/secops-triage/status')).data;
      } catch (error) {
        if (isAxiosError(error) && error.response?.status === 404) return null;
        throw error;
      }
    },
    enabled,
  });
};

// Security Scan Schedules
export interface SecurityScanSchedule {
  stage: string;
  scanType: string;
  enabled: boolean;
  dayOfWeek: number;
  timeOfDay: string;
  nextRunAt: string | null;
  lastRunAt?: string | null;
}

export const useSecurityScanSchedule = (scanType: string) => {
  return useQuery<SecurityScanSchedule>({
    queryKey: ['admin', 'security-scan-schedule', scanType],
    queryFn: async () => {
      const res = await api.get<SecurityScanSchedule>(`/api/admin/security-scan-schedule/${scanType}`);
      return res.data;
    },
    staleTime: 60 * 1000, // 1 minute
    refetchOnWindowFocus: true,
  });
};

/**
 * Batch response interface for all security scan schedules
 * Solves N+1 API problem by fetching all schedules in a single request
 */
export interface SecurityScanSchedules {
  web: Omit<SecurityScanSchedule, 'stage' | 'scanType'> | null;
  cloud: Omit<SecurityScanSchedule, 'stage' | 'scanType'> | null;
}

/**
 * Fetch all security scan schedules in a single request
 * Replaces individual `useSecurityScanSchedule` calls with one batch request
 */
export const useSecurityScanSchedules = () => {
  return useQuery<SecurityScanSchedules>({
    queryKey: ['admin', 'security-scan-schedules'],
    queryFn: async () => {
      const res = await api.get<SecurityScanSchedules>('/api/admin/security-scan-schedules');
      return res.data;
    },
    staleTime: 60 * 1000, // 1 minute
    refetchOnWindowFocus: true,
  });
};

export const useUpdateSecurityScanSchedule = (scanType: string) => {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (config: { enabled: boolean }) => {
      const res = await api.post(`/api/admin/security-scan-schedule/${scanType}`, config);
      return res.data;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({
        queryKey: ['admin', 'security-scan-schedule', scanType],
      });
      queryClient.invalidateQueries({
        queryKey: ['admin', 'security-scan-schedules'],
      });
      queryClient.invalidateQueries({
        queryKey: ['admin', 'security-dashboard', 'overview'],
      });
    },
  });
};

export const useGetTeamMembers = () => {
  return useQuery({
    queryKey: ['admin', 'team-members'],
    queryFn: async () => {
      const res = await api.get<IInternalTeamMemberDocument[]>('/api/admin/team-members');
      return res.data;
    },
  });
};

export const useCreateTeamMember = () => {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (payload: Partial<IInternalTeamMemberDocument>) => {
      const res = await api.post<IInternalTeamMemberDocument>('/api/admin/team-members', payload);
      return res.data;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['admin', 'team-members'] });
    },
  });
};

export const useUpdateTeamMember = () => {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (payload: Partial<IInternalTeamMemberDocument> & { id: string }) => {
      const res = await api.put<IInternalTeamMemberDocument>('/api/admin/team-members', payload);
      return res.data;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['admin', 'team-members'] });
    },
  });
};

export const useDeleteTeamMember = () => {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (id: string) => {
      await api.delete('/api/admin/team-members', {
        params: { id },
      });
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['admin', 'team-members'] });
    },
  });
};

export interface AttackSimulationData {
  stage: string;
  runs: ISecurityFindingRunDocument[];
  findings: ISecurityFindingDocument[];
}

export const useAttackSimulationData = () => {
  return useQuery<AttackSimulationData>({
    queryKey: ['admin', 'security-dashboard', 'attack-simulation'],
    queryFn: async () => {
      const res = await api.get<AttackSimulationData>('/api/admin/security-dashboard/attack-simulation');
      return res.data;
    },
    staleTime: 30 * 1000, // 30 seconds - runs change infrequently outside of active investigation
    refetchOnWindowFocus: true,
    refetchOnReconnect: true,
    refetchOnMount: true,
    // Poll every 10s while a run is in flight so the UI reflects probe progress without
    // requiring the user to refresh. Stops polling once the run reaches a terminal state.
    refetchInterval: data => {
      const latestRun = data?.state?.data?.runs?.[0];
      return latestRun?.status === 'running' ? 10_000 : false;
    },
  });
};

export interface RunAttackSimulationResponse {
  queued: boolean;
  runId: string;
}

export const useRunAttackSimulation = () => {
  const queryClient = useQueryClient();

  return useMutation<RunAttackSimulationResponse>({
    mutationFn: async () => {
      const res = await api.post<RunAttackSimulationResponse>('/api/admin/security-dashboard/run-attack-simulation');
      return res.data;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({
        queryKey: ['admin', 'security-dashboard', 'attack-simulation'],
      });
    },
  });
};

export const useSecurityIncidentSignals = (range: IncidentRange, options?: { enabled?: boolean }) => {
  return useQuery<IncidentSignals>({
    enabled: options?.enabled ?? true,
    queryKey: ['admin', 'security-dashboard', 'incident-signals', range],
    queryFn: async () => {
      const res = await api.get<IncidentSignals>('/api/admin/security-dashboard/incident-signals', {
        params: { range },
      });
      return res.data;
    },
    staleTime: 60 * 1000, // matches the server-side cache TTL
    refetchInterval: 60 * 1000,
    refetchOnWindowFocus: true,
  });
};

export const useSecurityIncidentState = () => {
  return useQuery<IncidentState>({
    queryKey: ['admin', 'security-dashboard', 'incident-state'],
    queryFn: async () => {
      const res = await api.get<IncidentState>('/api/admin/security-dashboard/incident-state');
      return res.data;
    },
    staleTime: 60 * 1000,
    refetchInterval: 60 * 1000,
    refetchOnWindowFocus: true,
  });
};

export const useSignupAnomaly = () => {
  return useQuery({
    queryKey: ['admin-signup-anomaly'],
    queryFn: async () => (await api.get<SignupAnomalySnapshot>('/api/admin/signup-anomaly')).data,
    staleTime: 60_000,
    refetchInterval: 60_000,
  });
};
