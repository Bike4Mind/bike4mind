import CountBadge from './CountBadge';

interface AgentsCountBadgeProps {
  count: number;
  /** Text and fill color (default: see CountBadge) */
  color?: string;
  /** Custom background color opacity (default: '26' for 15% opacity) */
  backgroundOpacity?: string;
  /** Font size for the count text (default: '13px') */
  fontSize?: string;
  /** Font weight for the count text (default: '500') */
  fontWeight?: string;
  /** Width of the badge (default: '30px') */
  width?: string;
  /** Minimum width of the badge (default: '30px') */
  minWidth?: string;
  /** Border radius (default: '2px') */
  borderRadius?: string;
  /** Custom margin (default: { ml: 1 }) */
  margin?: string | object;
  /** Prefix text before the count (default: '+') */
  prefix?: string;
  /** Custom styling override */
  sx?: object;
}

const AgentsCountBadge = ({
  count,
  color,
  backgroundOpacity = '26',
  fontSize = '13px',
  fontWeight = '500',
  borderRadius = '2px',
  margin = { ml: 1 },
  prefix = '',
  sx = {},
}: AgentsCountBadgeProps) => {
  return (
    <CountBadge
      count={count}
      color={color}
      backgroundOpacity={backgroundOpacity}
      fontSize={fontSize}
      fontWeight={fontWeight}
      borderRadius={borderRadius}
      margin={margin}
      prefix={prefix}
      sx={sx}
    />
  );
};

export default AgentsCountBadge;
