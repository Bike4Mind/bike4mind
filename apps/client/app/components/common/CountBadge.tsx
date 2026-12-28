import { Box, useTheme } from '@mui/joy';
import { green } from '../../utils/themes/colors';

interface CountBadgeProps {
  count: number;
  /** Text and fill color (default: green[800] fill, with green[950] text in light mode) */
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
  /** Custom margin (default: '0px 4px 0 0px') */
  margin?: string | object;
  /** Prefix text before the count (default: '+') */
  prefix?: string;
  /** Custom styling override */
  sx?: object;
}

const CountBadge = ({
  count,
  color,
  backgroundOpacity = '26',
  fontSize = '13px',
  fontWeight = '500',
  width = '30px',
  minWidth = '30px',
  borderRadius = '2px',
  margin = '0px 4px 0 0px',
  prefix = '+',
  sx = {},
}: CountBadgeProps) => {
  const theme = useTheme();
  // green[800] text on its own 15% fill is about 2.2:1 on a light surface, so the
  // default text takes the darker step there. The fill stays green[800] in both modes.
  const textColor = color ?? (theme.palette.mode === 'dark' ? green[800] : green[950]);

  if (count === 0) return null;

  return (
    <Box
      className="count-badge"
      // Fill only, no outline: the badge sits inside an outlined button already.
      sx={{
        backgroundColor: `${color ?? green[800]}${backgroundOpacity}`,
        color: textColor,
        borderRadius: borderRadius,
        fontSize: fontSize,
        fontWeight: fontWeight,
        width: width,
        minWidth: minWidth,
        height: '20px', // Fixed height for consistent alignment
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        textAlign: 'center',
        ...(typeof margin === 'string' ? { m: margin } : margin),
        ...sx,
      }}
    >
      {prefix}
      {count}
    </Box>
  );
};

export default CountBadge;
