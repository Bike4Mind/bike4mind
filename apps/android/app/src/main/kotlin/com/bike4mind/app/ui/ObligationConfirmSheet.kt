package com.bike4mind.app.ui

import android.content.res.Configuration
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.RadioButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.tooling.preview.Preview
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.bike4mind.app.R
import com.bike4mind.kit.obligations.AmountException
import com.bike4mind.kit.obligations.AmountProblem
import com.bike4mind.kit.obligations.HandoffPhase
import com.bike4mind.kit.obligations.HandoffProblem
import com.bike4mind.kit.obligations.HandoffState
import com.bike4mind.kit.obligations.LakeOption
import com.bike4mind.kit.obligations.Obligation
import com.bike4mind.kit.obligations.ObligationHandoffController
import java.io.File
import kotlinx.coroutines.launch

/**
 * "Hand to assistant" for a scanned bill: shows what the assistant read and lets the user correct it before
 * confirming, which files the scan into the chosen lake so the brief can remind them before it is due. Owns the
 * controller, starts the upload once, and keeps the sheet open while a save is in flight.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ObligationConfirmRoute(
    controller: ObligationHandoffController,
    scan: File,
    text: String,
    onClose: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val state by controller.state.collectAsStateWithLifecycle()
    val scope = rememberCoroutineScope()
    LaunchedEffect(controller) {
        if (state.phase == HandoffPhase.UPLOADING) controller.start(scan, text)
    }
    ModalBottomSheet(onDismissRequest = { if (state.phase != HandoffPhase.SAVING) onClose() }, modifier = modifier) {
        ObligationConfirmSheet(
            state = state,
            amountProblem = (controller.parsedAmount.exceptionOrNull() as? AmountException)?.problem,
            canConfirm = controller.canConfirm,
            rejectionMessage = controller.rejectionMessage,
            onAmountChange = { value -> controller.edit { it.copy(amountText = value) } },
            onPayeeChange = { value -> controller.edit { it.copy(payee = value) } },
            onDueDateChange = { value -> controller.edit { it.copy(dueDate = value.trim().ifEmpty { null }) } },
            onDestinationChange = { lakeId -> controller.edit { it.copy(destinationLakeId = lakeId) } },
            onConfirm = { scope.launch { controller.confirm() } },
            onClose = onClose,
        )
    }
}

/** The sheet's body. [onDestinationChange] gets null for "don't file it". */
@Composable
fun ObligationConfirmSheet(
    state: HandoffState,
    amountProblem: AmountProblem?,
    canConfirm: Boolean,
    rejectionMessage: String?,
    onAmountChange: (String) -> Unit,
    onPayeeChange: (String) -> Unit,
    onDueDateChange: (String) -> Unit,
    onDestinationChange: (String?) -> Unit,
    onConfirm: () -> Unit,
    onClose: () -> Unit,
    modifier: Modifier = Modifier,
) {
    Column(
        modifier = modifier.fillMaxWidth().padding(Spacing.m).verticalScroll(rememberScrollState()),
        verticalArrangement = Arrangement.spacedBy(Spacing.s),
    ) {
        Text(stringResource(R.string.obligation_title), style = MaterialTheme.typography.titleMedium)
        when (state.phase) {
            HandoffPhase.UPLOADING, HandoffPhase.EXTRACTING -> Row(
                horizontalArrangement = Arrangement.spacedBy(Spacing.s),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                CircularProgressIndicator()
                Text(
                    stringResource(
                        if (state.phase == HandoffPhase.UPLOADING) R.string.obligation_uploading else R.string.obligation_reading,
                    ),
                )
            }
            HandoffPhase.FAILED -> {
                Text(problemText(state.problem, rejectionMessage), color = MaterialTheme.colorScheme.error)
                TextButton(onClick = onClose, modifier = Modifier.testTag("obligation-close-btn")) {
                    Text(stringResource(R.string.obligation_close))
                }
            }
            HandoffPhase.DONE -> {
                Text(stringResource(R.string.obligation_saved))
                TextButton(onClick = onClose, modifier = Modifier.testTag("obligation-close-btn")) {
                    Text(stringResource(R.string.obligation_close))
                }
            }
            HandoffPhase.REVIEWING, HandoffPhase.SAVING -> {
                val editable = state.phase == HandoffPhase.REVIEWING
                state.obligation?.summary?.takeIf { it.isNotEmpty() }?.let { Text(it, style = MaterialTheme.typography.bodySmall) }
                OutlinedTextField(
                    value = state.amountText,
                    onValueChange = onAmountChange,
                    label = { Text(stringResource(R.string.obligation_amount, state.currency)) },
                    keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Decimal),
                    isError = amountProblem != null,
                    supportingText = if (amountProblem == null) {
                        null
                    } else {
                        {
                            Text(
                                stringResource(
                                    if (amountProblem == AmountProblem.NEGATIVE) {
                                        R.string.obligation_amount_negative
                                    } else {
                                        R.string.obligation_amount_invalid
                                    },
                                ),
                            )
                        }
                    },
                    enabled = editable,
                    modifier = Modifier.fillMaxWidth().testTag("obligation-amount-field"),
                )
                OutlinedTextField(
                    value = state.payee,
                    onValueChange = onPayeeChange,
                    label = { Text(stringResource(R.string.obligation_payee)) },
                    enabled = editable,
                    modifier = Modifier.fillMaxWidth().testTag("obligation-payee-field"),
                )
                OutlinedTextField(
                    value = state.dueDate ?: "",
                    onValueChange = onDueDateChange,
                    label = { Text(stringResource(R.string.obligation_due_date)) },
                    enabled = editable,
                    modifier = Modifier.fillMaxWidth().testTag("obligation-due-field"),
                )
                Text(stringResource(R.string.obligation_destination), style = MaterialTheme.typography.labelLarge)
                Column(modifier = Modifier.testTag("obligation-destination-picker")) {
                    DestinationRow(stringResource(R.string.obligation_no_destination), state.destinationLakeId == null, editable) { onDestinationChange(null) }
                    state.lakes.forEach { lake ->
                        DestinationRow(lake.name, state.destinationLakeId == lake.id, editable) { onDestinationChange(lake.id) }
                    }
                }
                if (state.problem != null) {
                    Text(
                        problemText(state.problem, rejectionMessage),
                        color = MaterialTheme.colorScheme.error,
                        modifier = Modifier.testTag("obligation-save-error"),
                    )
                }
                Button(
                    onClick = onConfirm,
                    enabled = canConfirm,
                    modifier = Modifier.fillMaxWidth().testTag("obligation-confirm-btn"),
                ) {
                    Text(stringResource(R.string.obligation_confirm))
                }
            }
        }
    }
}

@Composable
private fun DestinationRow(name: String, selected: Boolean, enabled: Boolean, onSelect: () -> Unit) {
    Row(verticalAlignment = Alignment.CenterVertically) {
        RadioButton(selected = selected, onClick = onSelect, enabled = enabled)
        Text(name)
    }
}

@Composable
private fun problemText(problem: HandoffProblem?, rejection: String?): String = when (problem) {
    HandoffProblem.REJECTED -> rejection ?: stringResource(R.string.obligation_problem_generic)
    HandoffProblem.NOT_FOUND -> stringResource(R.string.obligation_problem_not_found)
    HandoffProblem.STILL_CHECKING -> stringResource(R.string.obligation_problem_checking)
    HandoffProblem.DISMISSED -> stringResource(R.string.obligation_problem_dismissed)
    HandoffProblem.OFFLINE -> stringResource(R.string.obligation_problem_offline)
    HandoffProblem.GENERIC, null -> stringResource(R.string.obligation_problem_generic)
}

private val PREVIEW_LAKES = listOf(LakeOption("lake-bills", "Bills"), LakeOption("lake-home", "Home"))

private val PREVIEW_REVIEW = HandoffState(
    phase = HandoffPhase.REVIEWING,
    obligation = Obligation(id = "ob-1", fileId = "file-1", summary = "Water bill for November"),
    lakes = PREVIEW_LAKES,
    amountText = "120.50",
    payee = "City Water",
    dueDate = "2026-12-05",
    destinationLakeId = "lake-bills",
)

@Preview(name = "Uploading", showBackground = true)
@Composable
private fun ObligationUploadingPreview() {
    ObligationPreview(HandoffState(phase = HandoffPhase.UPLOADING))
}

@Preview(name = "Reading", showBackground = true)
@Preview(name = "Reading, dark", showBackground = true, uiMode = Configuration.UI_MODE_NIGHT_YES)
@Composable
private fun ObligationReadingPreview() {
    ObligationPreview(HandoffState(phase = HandoffPhase.EXTRACTING))
}

@Preview(name = "Reviewing", showBackground = true)
@Preview(name = "Reviewing, dark", showBackground = true, uiMode = Configuration.UI_MODE_NIGHT_YES)
@Composable
private fun ObligationReviewingPreview() {
    ObligationPreview(PREVIEW_REVIEW, canConfirm = true)
}

@Preview(name = "Amount invalid", showBackground = true)
@Preview(name = "Amount invalid, dark", showBackground = true, uiMode = Configuration.UI_MODE_NIGHT_YES)
@Composable
private fun ObligationAmountInvalidPreview() {
    ObligationPreview(PREVIEW_REVIEW.copy(amountText = "12abc"), amountProblem = AmountProblem.NOT_A_NUMBER)
}

@Preview(name = "Amount negative", showBackground = true)
@Composable
private fun ObligationAmountNegativePreview() {
    ObligationPreview(PREVIEW_REVIEW.copy(amountText = "-3"), amountProblem = AmountProblem.NEGATIVE)
}

@Preview(name = "Saving", showBackground = true)
@Composable
private fun ObligationSavingPreview() {
    ObligationPreview(PREVIEW_REVIEW.copy(phase = HandoffPhase.SAVING))
}

@Preview(name = "Save failed", showBackground = true)
@Preview(name = "Save failed, dark", showBackground = true, uiMode = Configuration.UI_MODE_NIGHT_YES)
@Composable
private fun ObligationSaveFailedPreview() {
    ObligationPreview(PREVIEW_REVIEW.copy(problem = HandoffProblem.OFFLINE), canConfirm = true)
}

@Preview(name = "Saved", showBackground = true)
@Preview(name = "Saved, dark", showBackground = true, uiMode = Configuration.UI_MODE_NIGHT_YES)
@Composable
private fun ObligationSavedPreview() {
    ObligationPreview(HandoffState(phase = HandoffPhase.DONE))
}

@Preview(name = "Failed", showBackground = true)
@Preview(name = "Failed, dark", showBackground = true, uiMode = Configuration.UI_MODE_NIGHT_YES)
@Composable
private fun ObligationFailedPreview() {
    ObligationPreview(HandoffState(phase = HandoffPhase.FAILED, problem = HandoffProblem.NOT_FOUND))
}

@Preview(name = "Rejected", showBackground = true)
@Composable
private fun ObligationRejectedPreview() {
    ObligationPreview(
        HandoffState(phase = HandoffPhase.FAILED, problem = HandoffProblem.REJECTED),
        rejectionMessage = "That file doesn't look like a bill or invoice.",
    )
}

@Composable
private fun ObligationPreview(
    state: HandoffState,
    amountProblem: AmountProblem? = null,
    canConfirm: Boolean = false,
    rejectionMessage: String? = null,
) {
    B4MTheme {
        Surface {
            ObligationConfirmSheet(
                state = state,
                amountProblem = amountProblem,
                canConfirm = canConfirm,
                rejectionMessage = rejectionMessage,
                onAmountChange = {},
                onPayeeChange = {},
                onDueDateChange = {},
                onDestinationChange = {},
                onConfirm = {},
                onClose = {},
            )
        }
    }
}
