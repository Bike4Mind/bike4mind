package com.bike4mind.app.ui

import androidx.annotation.DrawableRes
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.PlainTooltip
import androidx.compose.material3.Text
import androidx.compose.material3.TooltipAnchorPosition
import androidx.compose.material3.TooltipBox
import androidx.compose.material3.TooltipDefaults
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.rememberTooltipState
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.tooling.preview.Preview
import com.bike4mind.app.R

/**
 * A top bar action drawn as an icon. [label] is what TalkBack reads and what a long press shows, so the action stays
 * nameable without its text. IconButton keeps the 48dp touch target.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun TopBarIconButton(
    @DrawableRes icon: Int,
    label: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    enabled: Boolean = true,
) {
    TooltipBox(
        positionProvider = TooltipDefaults.rememberTooltipPositionProvider(TooltipAnchorPosition.Below),
        tooltip = { PlainTooltip { Text(label) } },
        state = rememberTooltipState(),
    ) {
        IconButton(onClick = onClick, enabled = enabled, modifier = modifier) {
            Icon(painterResource(icon), contentDescription = label)
        }
    }
}

/** The navigation icon for every screen that goes back; the arrow mirrors in right-to-left layouts. */
@Composable
fun TopBarBackButton(onClick: () -> Unit, modifier: Modifier = Modifier, enabled: Boolean = true) {
    TopBarIconButton(R.drawable.ic_arrow_back, stringResource(R.string.action_back), onClick, modifier, enabled)
}

/** A top bar title held to one line, so a large font scale ellipsizes it rather than crowding out the actions. */
@Composable
fun TopBarTitle(text: String, modifier: Modifier = Modifier) {
    Text(text, modifier = modifier, maxLines = 1, overflow = TextOverflow.Ellipsis)
}

@OptIn(ExperimentalMaterial3Api::class)
@Preview
@Composable
private fun TopBarButtonsPreview() {
    B4MTheme {
        TopAppBar(
            title = { TopBarTitle(stringResource(R.string.brief_title)) },
            navigationIcon = { TopBarBackButton(onClick = {}) },
            actions = { TopBarIconButton(R.drawable.ic_settings, stringResource(R.string.sessions_settings), onClick = {}) },
        )
    }
}
