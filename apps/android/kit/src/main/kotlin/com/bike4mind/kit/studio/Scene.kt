package com.bike4mind.kit.studio

import com.bike4mind.kit.media.MediaApi
import com.bike4mind.kit.media.MediaItem
import com.bike4mind.kit.media.MediaKind
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.async
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch

/** How the soundtrack is fitted to the video: `SCENE_AUDIO_FITS` (b4m-core/common/src/scene/index.ts). */
enum class SceneAudioFit(val wire: String) {
    /** Cut the music where the video ends. */
    TRIM("trim"),

    /** Repeat the music until the video ends. */
    LOOP("loop"),
}

/** A Scene as the compose route takes it. Null fades leave them to the server's defaults. */
data class SceneRequest(
    val videoFileId: String,
    val audioFileId: String,
    val fit: SceneAudioFit = SceneAudioFit.TRIM,
    val fadeInSeconds: Double? = null,
    val fadeOutSeconds: Double? = null,
    val coverFileId: String? = null,
    val title: String? = null,
    /** What the progress tile shows: the title, else the two parts it is made from. */
    val label: String = "Scene",
)

/** Why a draft cannot be sent yet; the app words each one. */
enum class SceneIssue { NEEDS_VIDEO, NEEDS_AUDIO, TITLE_TOO_LONG }

/**
 * The Scene screen's choices. An untouched draft trims the music and sends no fade, so the server's own defaults
 * apply. Twin of apps/ios SceneDraft (B4MKit/Studio/Scene.swift).
 */
data class SceneDraft(
    val video: MediaItem? = null,
    val audio: MediaItem? = null,
    val cover: MediaItem? = null,
    val fit: SceneAudioFit = SceneAudioFit.TRIM,
    /** On leaves the fade to the server; off sends a zero fade-in and fade-out. */
    val fades: Boolean = true,
    val title: String = "",
) {
    /** The slot still to fill: a draft started from a video waits for music, and the other way round. */
    val partnerKind: MediaKind?
        get() = when {
            video == null -> MediaKind.VIDEO
            audio == null -> MediaKind.AUDIO
            else -> null
        }

    private val trimmedTitle: String get() = title.trim()

    val issue: SceneIssue?
        get() = when {
            video == null -> SceneIssue.NEEDS_VIDEO
            audio == null -> SceneIssue.NEEDS_AUDIO
            // `SCENE_TITLE_MAX_LENGTH` counts UTF-16 code units, as a Kotlin String's length does.
            trimmedTitle.length > MAXIMUM_TITLE_LENGTH -> SceneIssue.TITLE_TOO_LONG
            else -> null
        }

    /** The request, or null while [issue] is set. Each slot only takes its own kind of file. */
    val request: SceneRequest?
        get() {
            if (issue != null) return null
            val video = video?.takeIf { it.kind == MediaKind.VIDEO } ?: return null
            val audio = audio?.takeIf { it.kind == MediaKind.AUDIO } ?: return null
            val title = trimmedTitle.ifEmpty { null }
            return SceneRequest(
                videoFileId = video.id,
                audioFileId = audio.id,
                fit = fit,
                fadeInSeconds = if (fades) null else 0.0,
                fadeOutSeconds = if (fades) null else 0.0,
                coverFileId = cover?.takeIf { it.kind == MediaKind.IMAGE }?.id,
                title = title,
                label = title ?: "${video.displayTitle ?: video.fileName} + ${audio.displayTitle ?: audio.fileName}",
            )
        }

    companion object {
        /** `SCENE_TITLE_MAX_LENGTH` (b4m-core/common/src/scene/index.ts). */
        const val MAXIMUM_TITLE_LENGTH = 200

        /** A draft starting from one finished item: a video or a music track. Null for an image. */
        fun startingFrom(item: MediaItem): SceneDraft? = when (item.kind) {
            MediaKind.VIDEO -> SceneDraft(video = item)
            MediaKind.AUDIO -> SceneDraft(audio = item)
            MediaKind.IMAGE -> null
        }
    }
}

/** A gallery list the Scene screen offers. */
sealed interface SceneChoices {
    data object Loading : SceneChoices

    data class Loaded(val items: List<MediaItem>) : SceneChoices

    data object Failed : SceneChoices
}

data class SceneComposerState(
    val draft: SceneDraft,
    /** The slot the person fills, fixed when the screen opens so its list stays up after a pick. */
    val openSlot: MediaKind?,
    val partners: SceneChoices = SceneChoices.Loading,
    val covers: SceneChoices = SceneChoices.Loading,
    val submitting: Boolean = false,
    val error: StudioSubmitError? = null,
    /** The compose job started; the screen closes and its tile takes over. */
    val started: Boolean = false,
) {
    val canSubmit: Boolean get() = !submitting && !started && draft.request != null
}

/**
 * The Scene screen: picks the other half of the pair, the fit and an optional cover, then starts the compose job
 * and hands it to the tracker. Twin of apps/ios SceneComposerViewModel (B4MKit/Studio/Scene.swift).
 */
class SceneComposerController(
    draft: SceneDraft,
    private val api: StudioApi,
    private val media: MediaApi,
    private val tracker: GenerationTracker,
    private val scope: CoroutineScope,
    private val now: () -> Long = System::currentTimeMillis,
) {
    private val mutableState = MutableStateFlow(SceneComposerState(draft, draft.partnerKind))
    val state: StateFlow<SceneComposerState> = mutableState.asStateFlow()

    fun load() {
        scope.launch {
            val partners = async { list(state.value.openSlot) }
            val covers = async { list(MediaKind.IMAGE) }
            val loadedPartners = partners.await()
            val loadedCovers = covers.await()
            mutableState.update { it.copy(partners = loadedPartners, covers = loadedCovers) }
        }
    }

    private suspend fun list(kind: MediaKind?): SceneChoices {
        kind ?: return SceneChoices.Loaded(emptyList())
        return try {
            SceneChoices.Loaded(media.list(kind, page = 1, limit = PAGE_SIZE).items)
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (failure: Exception) {
            SceneChoices.Failed
        }
    }

    /** Fills the slot matching the item's kind: a video, the music or the cover. */
    fun pick(item: MediaItem) {
        mutableState.update { state ->
            val draft = when (item.kind) {
                MediaKind.VIDEO -> state.draft.copy(video = item)
                MediaKind.AUDIO -> state.draft.copy(audio = item)
                MediaKind.IMAGE -> state.draft.copy(cover = item)
            }
            state.copy(draft = draft, error = null)
        }
    }

    fun clearCover() = edit { it.copy(cover = null) }

    fun setFit(fit: SceneAudioFit) = edit { it.copy(fit = fit) }

    fun setFades(fades: Boolean) = edit { it.copy(fades = fades) }

    fun setTitle(title: String) = edit { it.copy(title = title) }

    private fun edit(change: (SceneDraft) -> SceneDraft) {
        mutableState.update { it.copy(draft = change(it.draft)) }
    }

    /** Starts the compose job. Ignored while one is starting or the draft is incomplete. */
    fun submit() {
        val current = state.value
        val request = current.draft.request ?: return
        if (!current.canSubmit) return
        mutableState.update { it.copy(submitting = true, error = null) }
        scope.launch {
            try {
                val admittedEpoch = tracker.awaitReady()
                tracker.track(api.composeScene(request, now()), admittedEpoch)
                mutableState.update { it.copy(submitting = false, started = true) }
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (failure: Exception) {
                mutableState.update { it.copy(submitting = false, error = StudioSubmitError.from(failure)) }
            }
        }
    }

    companion object {
        /** One gallery page per list; the newest first, which is where a fresh pair usually is. */
        const val PAGE_SIZE = 60
    }
}
