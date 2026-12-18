import { useState } from 'react';
import { Box, Button } from '@mui/joy';
import RemoveCircleOutlineIcon from '@mui/icons-material/RemoveCircleOutline';
import { useFollowDataLake, useUnfollowDataLake } from '@client/app/hooks/data/dataLakes';
import { RowActionsMenu, RowMenuItem } from '@client/app/components/datalake/rowActionsMenu';

interface LakeFollowButtonProps {
  lakeId: string;
  lakeName: string;
  isFollowed: boolean;
}

/**
 * Follow / Following for a public lake. "Following" turns into "Unfollow" on hover, or on a first
 * tap where there is no hover, and the overflow menu offers Unfollow as well.
 */
export default function LakeFollowButton({ lakeId, lakeName, isFollowed }: LakeFollowButtonProps) {
  const follow = useFollowDataLake();
  const unfollow = useUnfollowDataLake();
  const [revealUnfollow, setRevealUnfollow] = useState(false);
  const pending = follow.isPending || unfollow.isPending;

  const doUnfollow = () => {
    setRevealUnfollow(false);
    unfollow.mutate({ id: lakeId, name: lakeName });
  };

  return (
    // Stops clicks here (and in the portalled menu, whose events bubble through React) from
    // reaching a clickable parent such as a Discover card.
    <Box
      onClick={e => e.stopPropagation()}
      sx={{ display: 'inline-flex', alignItems: 'center', gap: 0.5, flexShrink: 0 }}
    >
      {isFollowed ? (
        <>
          <Button
            size="sm"
            variant={revealUnfollow ? 'outlined' : 'soft'}
            color={revealUnfollow ? 'danger' : 'neutral'}
            loading={pending}
            aria-label={revealUnfollow ? `Unfollow ${lakeName}` : `Following ${lakeName}`}
            data-testid={`lake-following-btn-${lakeId}`}
            onMouseEnter={() => setRevealUnfollow(true)}
            onMouseLeave={() => setRevealUnfollow(false)}
            onBlur={() => setRevealUnfollow(false)}
            onClick={() => (revealUnfollow ? doUnfollow() : setRevealUnfollow(true))}
            sx={{ minWidth: 92, fontSize: '13px' }}
          >
            {revealUnfollow ? 'Unfollow' : 'Following'}
          </Button>
          <RowActionsMenu testId={`lake-follow-menu-${lakeId}`} ariaLabel={`More options for ${lakeName}`}>
            <RowMenuItem
              testId={`lake-unfollow-menuitem-${lakeId}`}
              icon={<RemoveCircleOutlineIcon sx={{ fontSize: 16 }} />}
              label="Unfollow"
              onClick={doUnfollow}
              danger
            />
          </RowActionsMenu>
        </>
      ) : (
        <Button
          size="sm"
          variant="solid"
          color="primary"
          loading={pending}
          aria-label={`Follow ${lakeName}`}
          data-testid={`lake-follow-btn-${lakeId}`}
          onClick={() => follow.mutate({ id: lakeId, name: lakeName })}
          sx={{ minWidth: 92, fontSize: '13px' }}
        >
          Follow
        </Button>
      )}
    </Box>
  );
}
