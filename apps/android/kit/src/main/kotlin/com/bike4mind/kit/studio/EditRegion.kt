package com.bike4mind.kit.studio

import kotlin.math.max
import kotlin.math.min

/** An axis-aligned box, in view pixels or normalised to an image, with the origin top-left. */
data class Box(val left: Float, val top: Float, val right: Float, val bottom: Float) {
    val width: Float get() = right - left
    val height: Float get() = bottom - top

    operator fun contains(point: Pair<Float, Float>): Boolean = point.first in left..right && point.second in top..bottom

    companion object {
        /** The box spanned by two corners, in either order. */
        fun spanning(x1: Float, y1: Float, x2: Float, y2: Float) = Box(min(x1, x2), min(y1, y2), max(x1, x2), max(y1, y2))
    }
}

/**
 * One box a person drew on an image, with what should change inside it. [rect] is normalised to the image (0-1 on
 * both axes), so it survives any change in how big the image is drawn. Twin of apps/ios EditRegion
 * (B4MKit/Studio/EditRegion.swift).
 */
data class EditRegion(val id: String, val rect: Box, val prompt: String = "") {
    /** `[y_min, x_min, y_max, x_max]`, the order the image job API takes (vertical axis first). */
    val bbox: List<Double> get() = listOf(rect.top, rect.left, rect.bottom, rect.right).map { it.toDouble() }
}

/** Maps between where a box is drawn on screen and where it sits in the image. */
object RegionGeometry {
    /** `MAX_BFL_EDIT_REGIONS` (b4m-core/common/src/llm.ts). */
    const val MAXIMUM_REGIONS = 8

    /**
     * Smallest box side, as a fraction of the image. The server only needs a box to survive snapping to its 0-1000
     * grid; this is larger so a stray touch does not become a region.
     */
    const val MINIMUM_SIDE = 0.02f

    /** Where an image of [imageWidth] x [imageHeight] lands when fitted and centred in the container. */
    fun fittedFrame(imageWidth: Float, imageHeight: Float, containerWidth: Float, containerHeight: Float): Box? {
        if (imageWidth <= 0f || imageHeight <= 0f || containerWidth <= 0f || containerHeight <= 0f) return null
        val scale = min(containerWidth / imageWidth, containerHeight / imageHeight)
        val width = imageWidth * scale
        val height = imageHeight * scale
        val left = (containerWidth - width) / 2
        val top = (containerHeight - height) / 2
        return Box(left, top, left + width, top + height)
    }

    /** A box drawn in view space, clipped to the image and normalised; null when what is left is too small. */
    fun normalized(view: Box, imageFrame: Box): Box? {
        if (imageFrame.width <= 0f || imageFrame.height <= 0f) return null
        val left = max(view.left, imageFrame.left)
        val top = max(view.top, imageFrame.top)
        val right = min(view.right, imageFrame.right)
        val bottom = min(view.bottom, imageFrame.bottom)
        if (right <= left || bottom <= top) return null
        val rect = Box(
            (left - imageFrame.left) / imageFrame.width,
            (top - imageFrame.top) / imageFrame.height,
            (right - imageFrame.left) / imageFrame.width,
            (bottom - imageFrame.top) / imageFrame.height,
        )
        return rect.takeIf { it.width >= MINIMUM_SIDE && it.height >= MINIMUM_SIDE }
    }

    /** The inverse of [normalized]: where a stored region is drawn for the current layout. */
    fun viewRect(normalized: Box, imageFrame: Box) = Box(
        imageFrame.left + normalized.left * imageFrame.width,
        imageFrame.top + normalized.top * imageFrame.height,
        imageFrame.left + normalized.right * imageFrame.width,
        imageFrame.top + normalized.bottom * imageFrame.height,
    )

    /** [rect] moved by a normalised offset, kept whole inside the image. */
    fun moved(rect: Box, dx: Float, dy: Float): Box {
        val x = (rect.left + dx).coerceIn(0f, 1f - rect.width) - rect.left
        val y = (rect.top + dy).coerceIn(0f, 1f - rect.height) - rect.top
        return Box(rect.left + x, rect.top + y, rect.right + x, rect.bottom + y)
    }
}

/** A region edit of an existing image's Files entry. */
data class ImageEditRequest(val sourceFileId: String, val modelId: String, val regions: List<EditRegion>) {
    /** The overall prompt the route requires: the region prompts joined, since each box carries its own. */
    val summaryPrompt: String get() = regions.joinToString("; ") { it.prompt.trim() }
}
