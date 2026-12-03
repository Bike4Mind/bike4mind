package com.bike4mind.kit.media

import java.time.Instant
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch

/**
 * How a parent file was used to make a child. Twin of apps/ios B4MKit/Media/Lineage.swift; the server's role list
 * grows over time (GENERATED_ASSET_LINEAGE_ROLES), so an unknown value is [OTHER] rather than a failed decode.
 */
enum class LineageRole(val wire: String?) {
    FIRST_FRAME("first_frame"),
    LAST_FRAME("last_frame"),
    REFERENCE("reference"),
    STYLE("style"),
    EXTEND_OF("extend_of"),
    VARIATION_OF("variation_of"),
    EDIT_SOURCE("edit_source"),
    MASK("mask"),
    SCENE_VIDEO("scene_video"),
    SCENE_AUDIO("scene_audio"),
    SCENE_COVER("scene_cover"),
    OTHER(null),
    ;

    companion object {
        fun fromWire(wire: String?): LineageRole = entries.firstOrNull { it.wire != null && it.wire == wire } ?: OTHER
    }
}

/** One file on a trail. A file the user cannot read is [redacted]: only its id is known. */
data class LineageNode(
    val id: String,
    val redacted: Boolean = false,
    /** Null for a file the gallery cannot show (a document) or a redacted one. */
    val kind: MediaKind? = null,
    val fileName: String = "",
    val mimeType: String = "",
    val prompt: String? = null,
    val url: String? = null,
    val createdAt: Instant? = null,
) {
    /** What opening this node shows; null when it is redacted or not media. */
    val mediaItem: MediaItem?
        get() {
            if (redacted) return null
            val kind = kind ?: return null
            return MediaItem(id, kind, fileName, mimeType, createdAt ?: Instant.EPOCH, url = url, prompt = prompt)
        }
}

data class LineageEdge(val parentId: String, val childId: String, val role: LineageRole)

/** A node next to the open file and the role that links them. */
data class LineageLink(val node: LineageNode, val role: LineageRole)

/** The trail around one file, as `GET /api/v1/files/{id}/lineage` returns it. */
data class FileLineage(
    val fileId: String,
    /** The file itself first, then its ancestors by depth. */
    val ancestors: List<LineageNode>,
    /** Files made directly from this one, newest first. */
    val children: List<LineageNode>,
    val edges: List<LineageEdge>,
) {
    /** The direct parents, one link per edge, in edge order. */
    val madeFrom: List<LineageLink>
        get() = edges.filter { it.childId == fileId }.mapNotNull { edge ->
            ancestors.firstOrNull { it.id == edge.parentId }?.let { LineageLink(it, edge.role) }
        }

    /** The direct children, in the server's order (newest first), one link per edge like [madeFrom]. */
    val madeInto: List<LineageLink>
        get() = children.flatMap { child ->
            val roles = edges.filter { it.childId == child.id && it.parentId == fileId }.map { it.role }
            roles.ifEmpty { listOf(LineageRole.OTHER) }.map { LineageLink(child, it) }
        }

    val isEmpty: Boolean get() = madeFrom.isEmpty() && madeInto.isEmpty()
}

sealed interface LineageState {
    data object Loading : LineageState
    data class Loaded(val lineage: FileLineage) : LineageState

    /** The chips are left out; the detail screen works without them. */
    data object Failed : LineageState
}

/** Loads the trail for the open file once. Twin of apps/ios LineageViewModel. */
class LineageController(private val fileId: String, private val api: MediaApi, private val scope: CoroutineScope) {
    private val mutableState = MutableStateFlow<LineageState>(LineageState.Loading)
    val state: StateFlow<LineageState> = mutableState.asStateFlow()

    private var job: Job? = null

    fun load() {
        if (job?.isActive == true) return
        mutableState.value = LineageState.Loading
        job = scope.launch {
            mutableState.value = try {
                LineageState.Loaded(api.lineage(fileId))
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                LineageState.Failed
            }
        }
    }
}
