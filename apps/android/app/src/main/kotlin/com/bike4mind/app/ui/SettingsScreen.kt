package com.bike4mind.app.ui

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.content.res.Configuration
import android.net.Uri
import android.provider.Settings
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.ListItem
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.tooling.preview.Preview
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.ViewModel
import androidx.lifecycle.compose.LifecycleEventEffect
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.viewModelScope
import androidx.lifecycle.viewmodel.compose.viewModel
import com.bike4mind.app.AppGraph
import com.bike4mind.app.R
import com.bike4mind.kit.account.AccountCallError
import com.bike4mind.kit.account.AccountDeletionController
import com.bike4mind.kit.account.AccountProfile
import com.bike4mind.kit.account.SettingsState
import com.bike4mind.kit.briefs.BusyBlockBriefState
import com.bike4mind.kit.credits.CreditsController
import com.bike4mind.kit.credits.CreditsState
import com.bike4mind.kit.push.NotificationCategory
import com.bike4mind.kit.voice.VoiceCatalog
import java.math.BigDecimal
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.launch

class SettingsViewModel(graph: AppGraph) : ViewModel() {
    val controller = graph.settings(viewModelScope).also { it.load() }
    val credits = graph.credits(viewModelScope).also { it.load() }
    val busyBlocks = graph.busyBlockBrief(viewModelScope).also { it.load() }
    val voiceCatalog = graph.voiceCatalog
    val voices = graph.voicePicker().also { picker -> viewModelScope.launch { picker.load() } }

    override fun onCleared() {
        // viewModelScope is already cancelled, and a sample may still be playing.
        CoroutineScope(Dispatchers.Main.immediate).launch(NonCancellable) { voices.stopSample() }
    }
}

/**
 * Settings wired to the app: the ViewModel, the calendar permission, the system settings pages and sign-out. The
 * screen itself is [SettingsScreen].
 */
@Composable
fun SettingsRoute(graph: AppGraph, onBack: () -> Unit, onDeleteAccount: () -> Unit) {
    val model = viewModel { SettingsViewModel(graph) }
    val state by model.controller.state.collectAsStateWithLifecycle()
    val credits by model.credits.state.collectAsStateWithLifecycle()
    val busyBlocks by model.busyBlocks.state.collectAsStateWithLifecycle()
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    var systemAllows by remember { mutableStateOf(NotificationManagerCompat.from(context).areNotificationsEnabled()) }
    val calendarPermission = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        model.busyBlocks.setEnabled(true, accessGranted = granted)
    }

    // Read here so the route recomposes, and offersVoices is re-read, whenever the catalog state changes.
    val catalogState by model.voiceCatalog.state.collectAsStateWithLifecycle()
    val voiceSelection by model.voiceCatalog.selection.collectAsStateWithLifecycle()
    val playingSampleId by model.voices.playingSampleId.collectAsStateWithLifecycle()
    val offersVoices = catalogState.let { model.voiceCatalog.offersVoices }
    var pickingVoice by rememberSaveable { mutableStateOf(false) }
    if (pickingVoice) {
        val catalog = catalogState
        VoicePickerDialog(
            state = VoicePickerUiState(
                voices = (catalog as? VoiceCatalog.State.Loaded)?.voices.orEmpty(),
                selectedId = voiceSelection?.id,
                playingSampleId = playingSampleId,
                loading = catalog == VoiceCatalog.State.Idle || catalog == VoiceCatalog.State.Loading,
                empty = catalog is VoiceCatalog.State.Failed || (catalog is VoiceCatalog.State.Loaded && catalog.voices.isEmpty()),
            ),
            onSelect = { voice -> scope.launch { model.voices.select(voice) } },
            onToggleSample = { voice -> scope.launch { model.voices.toggleSample(voice) } },
            onDismiss = {
                pickingVoice = false
                scope.launch { model.voices.stopSample() }
            },
        )
    }

    SettingsScreen(
        state = state,
        credits = credits,
        busyBlocks = busyBlocks,
        systemAllowsNotifications = systemAllows,
        serverUrl = graph.environment.baseUrl,
        offersVoices = offersVoices,
        voiceName = voiceSelection?.name,
        onBack = onBack,
        onRetryLoad = model.controller::load,
        onCategoryChange = model.controller::setEnabled,
        onRetryCredits = model.credits::load,
        onOpenSystemNotifications = {
            context.startActivity(
                Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, context.packageName),
            )
        },
        onBusyBlocksChange = { on ->
            val granted = ContextCompat.checkSelfPermission(context, Manifest.permission.READ_CALENDAR) == PackageManager.PERMISSION_GRANTED
            if (!on || granted) {
                model.busyBlocks.setEnabled(on, accessGranted = granted)
            } else {
                // Read by CalendarBusyBlockReader.access(): once asked, a missing grant means denied, not undecided.
                graph.busyBlockPermissions.markRequested()
                calendarPermission.launch(Manifest.permission.READ_CALENDAR)
            }
        },
        onOpenAppSettings = {
            context.startActivity(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.fromParts("package", context.packageName, null)))
        },
        onSignOut = { scope.launch { graph.signOut() } },
        onDeleteAccount = onDeleteAccount,
        onPickVoice = { pickingVoice = true },
    )

    // Coming back from the system settings page re-reads whether notifications are allowed.
    LifecycleEventEffect(Lifecycle.Event.ON_RESUME) {
        systemAllows = NotificationManagerCompat.from(context).areNotificationsEnabled()
    }
}

/** The profile header, a switch per push category, sign out and the way to account deletion. Twin of apps/ios SettingsView. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun SettingsScreen(
    state: SettingsState,
    credits: CreditsState,
    busyBlocks: BusyBlockBriefState,
    systemAllowsNotifications: Boolean,
    serverUrl: String,
    offersVoices: Boolean,
    voiceName: String?,
    onBack: () -> Unit,
    onRetryLoad: () -> Unit,
    onCategoryChange: (NotificationCategory, Boolean) -> Unit,
    onRetryCredits: () -> Unit,
    onOpenSystemNotifications: () -> Unit,
    onBusyBlocksChange: (Boolean) -> Unit,
    onOpenAppSettings: () -> Unit,
    onSignOut: () -> Unit,
    onDeleteAccount: () -> Unit,
    onPickVoice: () -> Unit,
    modifier: Modifier = Modifier,
) {
    Scaffold(
        modifier = modifier,
        topBar = {
            TopAppBar(
                title = { TopBarTitle(stringResource(R.string.settings_title)) },
                navigationIcon = { TopBarBackButton(onClick = onBack, modifier = Modifier.testTag("settings-back-btn")) },
            )
        },
    ) { padding ->
        LazyColumn(modifier = Modifier.fillMaxSize().padding(padding).readableWidth().testTag("settings-list")) {
            item {
                ProfileHeader(
                    name = state.profile?.displayName,
                    email = state.profile?.email,
                    initial = state.profile?.initial,
                    loading = state.loading && state.profile == null,
                )
            }
            item(key = "load-error") {
                val error = state.loadError
                Row(modifier = Modifier.padding(horizontal = Spacing.m), verticalAlignment = Alignment.CenterVertically) {
                    LiveRegionText(
                        error?.let { stringResource(R.string.settings_load_failed) + " " + accountErrorText(it) },
                        LiveRegionMode.Assertive,
                        color = MaterialTheme.colorScheme.error,
                        style = MaterialTheme.typography.bodySmall,
                        modifier = Modifier.weight(1f),
                    )
                    if (error != null) TextButton(onClick = onRetryLoad) { Text(stringResource(R.string.action_try_again)) }
                }
            }

            item { SectionHeader(stringResource(R.string.settings_notifications)) }
            item {
                Text(
                    stringResource(R.string.settings_notifications_intro),
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    modifier = Modifier.padding(horizontal = Spacing.m),
                )
            }
            if (!systemAllowsNotifications) {
                item {
                    SettingsActionRow(
                        headline = { Text(stringResource(R.string.settings_notifications_off)) },
                        supporting = { Text(stringResource(R.string.settings_notifications_open_system)) },
                        actionLabel = stringResource(R.string.settings_notifications_open_system_action),
                        tag = "settings-notifications-system-btn",
                        onClick = onOpenSystemNotifications,
                    )
                }
            }
            if (showsBusyBlockBrief(systemAllowsNotifications, busyBlocks)) {
                item {
                    BusyBlockBriefSection(state = busyBlocks, onToggle = onBusyBlocksChange, onOpenSettings = onOpenAppSettings)
                }
            }
            item(key = "save-error") {
                LiveRegionText(
                    state.saveError?.let { stringResource(R.string.settings_save_failed) + " " + accountErrorText(it) },
                    LiveRegionMode.Assertive,
                    color = MaterialTheme.colorScheme.error,
                    style = MaterialTheme.typography.bodySmall,
                    modifier = Modifier.padding(horizontal = Spacing.m, vertical = Spacing.xs),
                )
            }
            items(NotificationCategory.entries, key = { it.wire }) { category ->
                val (title, detail) = categoryText(category)
                ListItem(
                    headlineContent = { Text(stringResource(title)) },
                    supportingContent = { Text(stringResource(detail)) },
                    trailingContent = {
                        Switch(
                            checked = state.isEnabled(category),
                            onCheckedChange = { onCategoryChange(category, it) },
                            enabled = state.profile != null,
                            modifier = Modifier.testTag("settings-notification-${category.wire}-switch"),
                        )
                    },
                )
            }

            if (offersVoices) {
                item(key = "voice") {
                    SettingsActionRow(
                        headline = { Text(stringResource(R.string.voice_picker_title)) },
                        supporting = { Text(voiceName ?: stringResource(R.string.voice_picker_device)) },
                        actionLabel = stringResource(R.string.voice_picker_change),
                        tag = "settings-voice-btn",
                        onClick = onPickVoice,
                    )
                }
            }

            item { SectionHeader(stringResource(R.string.settings_account)) }
            item { CreditsRow(credits, onRetry = onRetryCredits) }
            item {
                SettingsActionRow(
                    headline = { Text(stringResource(R.string.settings_sign_out)) },
                    supporting = { Text(stringResource(R.string.settings_server, serverUrl)) },
                    actionLabel = stringResource(R.string.settings_sign_out_action),
                    tag = "settings-signout-btn",
                    onClick = onSignOut,
                )
            }
            item { HorizontalDivider() }
            item {
                SettingsActionRow(
                    headline = { Text(stringResource(R.string.settings_delete_account), color = MaterialTheme.colorScheme.error) },
                    supporting = { Text(stringResource(R.string.settings_delete_account_detail, AccountDeletionController.GRACE_PERIOD_DAYS)) },
                    actionLabel = stringResource(R.string.settings_delete_account_action),
                    tag = "settings-delete-account-btn",
                    onClick = onDeleteAccount,
                )
            }
        }
    }
}

/** A settings row that runs an action: TalkBack reads it as a button and announces [actionLabel] as what a double tap does. */
@Composable
internal fun SettingsActionRow(
    headline: @Composable () -> Unit,
    supporting: @Composable () -> Unit,
    actionLabel: String,
    tag: String,
    modifier: Modifier = Modifier,
    onClick: () -> Unit,
) {
    ListItem(
        headlineContent = headline,
        supportingContent = supporting,
        modifier = modifier.clickable(onClickLabel = actionLabel, role = Role.Button, onClick = onClick).testTag(tag),
    )
}

@Composable
private fun ProfileHeader(name: String?, email: String?, initial: String?, loading: Boolean) {
    Row(
        modifier = Modifier.fillMaxWidth().padding(Spacing.m).testTag("settings-profile"),
        horizontalArrangement = Arrangement.spacedBy(Spacing.m),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        // Grows with the font scale (never below AVATAR_SIZE) so the titleLarge initial is not clipped by the circle.
        val avatarSize = maxOf(AVATAR_SIZE, with(LocalDensity.current) { AVATAR_SIZE.value.sp.toDp() })
        Box(
            modifier = Modifier.size(avatarSize).background(MaterialTheme.colorScheme.primaryContainer, CircleShape),
            contentAlignment = Alignment.Center,
        ) {
            if (loading) {
                CircularProgressIndicator(modifier = Modifier.size(Spacing.l))
            } else {
                Text(initial.orEmpty(), style = MaterialTheme.typography.titleLarge, color = MaterialTheme.colorScheme.onPrimaryContainer)
            }
        }
        Column {
            name?.let { Text(it, style = MaterialTheme.typography.titleMedium) }
            email?.let { Text(it, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant) }
        }
    }
}

@Composable
private fun CreditsRow(state: CreditsState, onRetry: () -> Unit) {
    val balance = state.balance
    val error = state.error.takeIf { balance == null }
    ListItem(
        // The live region sits under the headline, not in supportingContent, so a loaded balance keeps a one-line row.
        headlineContent = {
            Column {
                Text(stringResource(R.string.settings_credits))
                LiveRegionText(
                    error?.let { accountErrorText(it) },
                    LiveRegionMode.Assertive,
                    style = MaterialTheme.typography.bodyMedium,
                    color = MaterialTheme.colorScheme.error,
                )
            }
        },
        trailingContent = {
            when {
                balance != null -> Text(
                    CreditsController.formatted(balance),
                    style = MaterialTheme.typography.bodyLarge.copy(fontFeatureSettings = "tnum"),
                    modifier = Modifier.testTag("settings-credits-balance"),
                )
                error != null -> TextButton(onClick = onRetry, modifier = Modifier.testTag("settings-credits-retry-btn")) {
                    Text(stringResource(R.string.action_try_again))
                }
                state.loading -> CircularProgressIndicator(modifier = Modifier.size(Spacing.l))
            }
        },
        modifier = Modifier.testTag("settings-credits-row"),
    )
}

@Composable
private fun SectionHeader(text: String) {
    Text(
        text,
        style = MaterialTheme.typography.titleSmall,
        color = MaterialTheme.colorScheme.primary,
        modifier = Modifier.padding(start = Spacing.m, end = Spacing.m, top = Spacing.l, bottom = Spacing.s),
    )
}

private fun categoryText(category: NotificationCategory): Pair<Int, Int> = when (category) {
    NotificationCategory.AGENT_COMPLETED -> R.string.category_agent_completed_title to R.string.category_agent_completed_detail
    NotificationCategory.AGENT_FAILED -> R.string.category_agent_failed_title to R.string.category_agent_failed_detail
    NotificationCategory.APPROVAL_NEEDED -> R.string.category_approval_needed_title to R.string.category_approval_needed_detail
    NotificationCategory.CHAT_COMPLETED -> R.string.category_chat_completed_title to R.string.category_chat_completed_detail
    NotificationCategory.GENERATION_READY -> R.string.category_generation_ready_title to R.string.category_generation_ready_detail
    NotificationCategory.AGENT_MESSAGE -> R.string.category_agent_message_title to R.string.category_agent_message_detail
    NotificationCategory.BRIEF_READY -> R.string.category_brief_ready_title to R.string.category_brief_ready_detail
}

@Composable
internal fun accountErrorText(error: AccountCallError): String = stringResource(
    when (error) {
        AccountCallError.OFFLINE -> R.string.account_error_offline
        AccountCallError.SIGNED_OUT -> R.string.account_error_signed_out
        AccountCallError.RATE_LIMITED -> R.string.account_error_rate_limited
        AccountCallError.SERVER -> R.string.account_error_server
    },
)

private val AVATAR_SIZE = 56.dp

private val PREVIEW_PROFILE = AccountProfile(
    displayName = "Ada Lovelace",
    email = "ada@example.com",
    pushPreferences = mapOf(NotificationCategory.CHAT_COMPLETED to false),
)

@Composable
private fun SettingsPreview(
    state: SettingsState,
    credits: CreditsState,
    systemAllowsNotifications: Boolean = true,
    busyBlocks: BusyBlockBriefState = BusyBlockBriefState(isLoaded = true),
    offersVoices: Boolean = false,
) {
    B4MTheme {
        SettingsScreen(
            state = state,
            credits = credits,
            busyBlocks = busyBlocks,
            systemAllowsNotifications = systemAllowsNotifications,
            serverUrl = "https://app.example.com",
            offersVoices = offersVoices,
            voiceName = null,
            onBack = {},
            onRetryLoad = {},
            onCategoryChange = { _, _ -> },
            onRetryCredits = {},
            onOpenSystemNotifications = {},
            onBusyBlocksChange = {},
            onOpenAppSettings = {},
            onSignOut = {},
            onDeleteAccount = {},
            onPickVoice = {},
        )
    }
}

@Preview(name = "Loaded", showBackground = true)
@Preview(name = "Loaded, dark", showBackground = true, uiMode = Configuration.UI_MODE_NIGHT_YES)
@Composable
private fun SettingsLoadedPreview() {
    SettingsPreview(
        state = SettingsState(loading = false, profile = PREVIEW_PROFILE),
        credits = CreditsState(loading = false, balance = BigDecimal("1250.5")),
        busyBlocks = BusyBlockBriefState(isEnabled = true, isLoaded = true),
        offersVoices = true,
    )
}

@Preview(name = "Loading", showBackground = true)
@Preview(name = "Loading, dark", showBackground = true, uiMode = Configuration.UI_MODE_NIGHT_YES)
@Composable
private fun SettingsLoadingPreview() {
    SettingsPreview(state = SettingsState(), credits = CreditsState(), busyBlocks = BusyBlockBriefState())
}

@Preview(name = "Errors", showBackground = true)
@Preview(name = "Errors, dark", showBackground = true, uiMode = Configuration.UI_MODE_NIGHT_YES)
@Composable
private fun SettingsErrorPreview() {
    SettingsPreview(
        state = SettingsState(loading = false, loadError = AccountCallError.OFFLINE),
        credits = CreditsState(loading = false, error = AccountCallError.SERVER),
        systemAllowsNotifications = false,
    )
}
