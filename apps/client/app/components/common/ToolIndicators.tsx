import { Box } from '@mui/joy';
import ImageIcon from '@mui/icons-material/Image';
import ScienceIcon from '@mui/icons-material/Science';
import WebFetchIcon from '@mui/icons-material/Language';
import AtlassianIcon from '@mui/icons-material/HdrAuto';
import GitHubIcon from '@mui/icons-material/GitHub';
import WebSearchIcon from '../svgs/icons/WebSearchIcon';
import SupportsToolsIcon from '../svgs/SupportsToolsIcon';
import CountBadge from './CountBadge';
import { green } from '../../utils/themes/colors';

// MCP servers that render as their own icon here. Enabled servers NOT in this set
// (e.g. linkedin, notion) have no icon, so they fall into the "+N" count badge
// instead. Callers computing that count must exclude these to avoid double-counting.
export const ICONED_MCP_SERVERS = ['github', 'atlassian'];

// MCP servers reachable only through agent delegation, not plain chat. Must stay in sync
// with the built-in agents that claim them via exclusiveMcpServers: GithubManagerAgent
// ('github') and ProjectManagerAgent ('atlassian').
//
// Lives here rather than in ToolsSection because both that panel and AdvancedAISettings
// need it, and importing it from ToolsSection would close an import cycle
// (ToolsSection already imports useAdvancedAISettings). These are also the servers
// `offerOnlyNamedTools` exempts (sharedToolBuilder.ts), so "Only tools I pick" withholds
// every OTHER server's tools while these still reach the model through delegation.
export const AGENT_ONLY_MCP_SERVERS = ['github', 'atlassian'];

interface ToolIndicatorsProps {
  activePrimaryTools: string[];
  isThinkingActive: boolean;
  otherActiveToolsCount: number;
  /** List of enabled MCP servers (e.g., ['confluence', 'jira']). When null, all available servers are shown. */
  enabledMcpServers?: string[] | null;
  /** List of MCP servers available in the database (e.g., ['github', 'atlassian']). Defaults to all servers. */
  availableMcpServers?: string[];
  /** Custom color for active tools (default: green[800]) */
  activeColor?: string;
  /** Size of the tool icons (default: '16px') */
  iconSize?: string;
  /** Gap between indicators (default: '12px') */
  gap?: string;
  /** Custom margins for individual icons */
  iconMargins?: {
    webSearch?: string;
    webFetch?: string;
    imageGeneration?: string;
    thinking?: string;
    confluence?: string;
    jira?: string;
    github?: string;
    counter?: string;
  };
}

// Show an MCP server only if it's available AND (no enable-list set, or it's listed).
const isMcpServerShown = (serverName: string, enabled: string[] | null, available: string[]) =>
  available.includes(serverName) && (enabled === null || enabled.includes(serverName));

// Must stay in sync with PRIMARY_TOOLS in useActiveTools, which keeps these out of the "+N" count.
const INDICATED_PRIMARY_TOOLS = ['web_search', 'web_fetch', 'image_generation', 'deep_research'];

/** Whether ToolIndicators would render anything, for buttons too narrow to show them. */
export const hasToolIndicators = ({
  activePrimaryTools,
  isThinkingActive,
  otherActiveToolsCount,
  enabledMcpServers = null,
  availableMcpServers = ICONED_MCP_SERVERS,
}: Pick<
  ToolIndicatorsProps,
  'activePrimaryTools' | 'isThinkingActive' | 'otherActiveToolsCount' | 'enabledMcpServers' | 'availableMcpServers'
>) =>
  activePrimaryTools.some(tool => INDICATED_PRIMARY_TOOLS.includes(tool)) ||
  isThinkingActive ||
  otherActiveToolsCount > 0 ||
  ICONED_MCP_SERVERS.some(server => isMcpServerShown(server, enabledMcpServers, availableMcpServers));

const ToolIndicators = ({
  activePrimaryTools,
  isThinkingActive,
  otherActiveToolsCount,
  enabledMcpServers = null,
  availableMcpServers = ICONED_MCP_SERVERS, // Default to the servers that have icons
  activeColor = green[800],
  iconSize = '16px',
  gap = '8px',
  iconMargins = {},
}: ToolIndicatorsProps) => {
  const indicators = [];

  const shouldShowMcpServer = (serverName: string) =>
    isMcpServerShown(serverName, enabledMcpServers, availableMcpServers);

  // Add primary tool icons
  if (activePrimaryTools.includes('web_search')) {
    indicators.push(
      <WebSearchIcon
        className="tool-indicator-web-search"
        key="search"
        sx={{
          fontSize: iconSize,
          color: activeColor,
          ...(iconMargins.webSearch && { m: iconMargins.webSearch }),
        }}
      />
    );
  }

  if (activePrimaryTools.includes('web_fetch')) {
    indicators.push(
      <WebFetchIcon
        className="tool-indicator-web-fetch"
        key="web-fetch"
        sx={{
          fontSize: iconSize,
          color: activeColor,
          ...(iconMargins.webFetch && { m: iconMargins.webFetch }),
        }}
      />
    );
  }

  if (activePrimaryTools.includes('image_generation')) {
    indicators.push(
      <ImageIcon
        className="tool-indicator-image-generation"
        key="image"
        sx={{
          fontSize: iconSize,
          color: activeColor,
          ...(iconMargins.imageGeneration && { m: iconMargins.imageGeneration }),
        }}
      />
    );
  }

  // Deep Research is costly per run, so it gets its own icon as a reminder rather than hiding in "+N".
  if (activePrimaryTools.includes('deep_research')) {
    indicators.push(
      <ScienceIcon
        className="tool-indicator-deep-research"
        key="deep-research"
        sx={{ fontSize: iconSize, color: activeColor }}
      />
    );
  }

  // Add MCP server icons
  if (shouldShowMcpServer('atlassian')) {
    indicators.push(
      <AtlassianIcon
        className="tool-indicator-confluence"
        key="confluence"
        sx={{
          fontSize: iconSize,
          color: activeColor,
          ...(iconMargins.confluence && { m: iconMargins.confluence }),
        }}
      />
    );
  }

  if (shouldShowMcpServer('github')) {
    indicators.push(
      <GitHubIcon
        className="tool-indicator-github"
        key="github"
        sx={{
          fontSize: iconSize,
          color: activeColor,
          ...(iconMargins.github && { m: iconMargins.github }),
        }}
      />
    );
  }

  // Add thinking icon
  if (isThinkingActive) {
    indicators.push(
      <Box
        className="tool-indicator-thinking"
        key="thinking"
        sx={{ m: iconMargins.thinking || '0px 0px 0 0px', display: 'inline-flex' }}
      >
        <SupportsToolsIcon width={20} height={20} fill={activeColor} />
      </Box>
    );
  }

  // Add count for other tools
  if (otherActiveToolsCount > 0) {
    indicators.push(
      <CountBadge
        key="count"
        prefix="+"
        count={otherActiveToolsCount}
        color={activeColor}
        margin={iconMargins.counter || '0px 0px 0 0px'}
        sx={{ width: 'auto', minWidth: 'auto', px: '6px' }}
      />
    );
  }

  if (indicators.length === 0) {
    return null;
  }

  return (
    <Box className="tool-indicators-container" sx={{ display: 'flex', alignItems: 'center', gap }}>
      {indicators}
    </Box>
  );
};

export default ToolIndicators;
