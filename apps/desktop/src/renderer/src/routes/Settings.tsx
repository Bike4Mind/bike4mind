import Box from '@mui/joy/Box';
import Stack from '@mui/joy/Stack';
import { useNavigate } from '@tanstack/react-router';
import { LocalRailAccount, SignedInRailAccount } from '../auth/RailAccount';
import { useAuthState } from '../auth/useAuthState';
import type { ClaudeImportKind } from '@shared/claudeImport';
import type { LaunchRequest } from '../chat/rail/launchPlace';
import { PlaceRail, type RailAccountContext } from '../chat/rail/PlaceRail';
import { useCustomizeAttention } from '../chat/CustomizePanel';
import { SettingsScreen } from '../chat/SettingsPanel';
import type { SettingId, SettingsSection } from '../chat/settingsNavigation';
import { TurnDot } from '../chat/TurnDot';
import { useAppUpdate } from '../chat/useAppUpdate';
import { isLocalChatActive, setLocalChatActive, showsShell } from './localChatMode';

/**
 * The settings route; it renders signed out too, since the server picker lives here. Wherever the
 * shell would show (see showsShell), the place rail stays beside it, so any place is one click away;
 * a click leaves Settings for that place. No icon is current: Settings is not a place.
 */
export function Settings({
  section,
  setting,
  importFocus,
}: {
  section: SettingsSection;
  setting?: SettingId;
  importFocus?: ClaudeImportKind;
}) {
  const state = useAuthState();
  const navigate = useNavigate();
  const update = useAppUpdate();
  const customizeAttention = useCustomizeAttention();
  const goHome = (launch: LaunchRequest = {}) => void navigate({ to: '/', search: launch });

  const screen = (
    <SettingsScreen
      auth={state && state.status !== 'initializing' ? state : null}
      section={section}
      setting={setting}
      importFocus={importFocus}
      onSection={next => void navigate({ to: '/settings', search: { section: next }, replace: true })}
      onOpenSetting={link => void navigate({ to: '/settings', search: link, replace: true })}
      onClose={() => goHome()}
    />
  );
  // No conversation is open here, so the turn dot reads as it does with none selected in the shell.
  const context: RailAccountContext = {
    status: <TurnDot state="no-session" />,
    onOpenCustomize: () => goHome({ screen: 'customize' }),
    onOpenModels: () => goHome({ screen: 'models' }),
    customizeAttention,
  };
  // One tree shape whether or not the rail shows, so auth resolving does not remount the settings.
  return (
    <Stack direction="row" sx={{ height: '100vh' }} data-testid="settings-route">
      {showsShell(state, isLocalChatActive()) && (
        <PlaceRail
          place={null}
          onSelect={place => goHome({ place })}
          account={
            state?.status === 'signed-in' || state?.reauthRequired ? (
              <SignedInRailAccount state={state} update={update} context={context} />
            ) : (
              <LocalRailAccount
                context={context}
                onSignIn={() => {
                  setLocalChatActive(false);
                  goHome();
                }}
              />
            )
          }
        />
      )}
      <Box sx={{ flex: 1, minWidth: 0 }}>{screen}</Box>
    </Stack>
  );
}
