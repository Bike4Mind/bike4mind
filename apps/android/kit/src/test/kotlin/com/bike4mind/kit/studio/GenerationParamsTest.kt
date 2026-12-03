package com.bike4mind.kit.studio

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

class GenerationParamsTest {
    private val image = ModelCapabilities.Image(
        sizes = listOf("1024x1024", "1536x1024"),
        defaultSize = "1024x1024",
        qualities = listOf("low", "high"),
        maxImages = 4,
        seed = true,
        transparentBackground = true,
        creditsPerImage = 6.0,
    )
    private val video = ModelCapabilities.Video(
        duration = DurationRule.Range(2.0, 10.0, 2.0),
        aspectRatios = listOf("16:9", "9:16"),
        resolutions = listOf("720p", "1080p"),
        defaultDuration = 6.0,
        defaultAspectRatio = "16:9",
        defaultResolution = "720p",
        audio = AudioSupport.OPTIONAL,
        creditsPerSecond = mapOf("720p" to 10.0, "1080p" to 25.0),
    )
    private val music = ModelCapabilities.Music(
        lyricsMaxChars = 100,
        duration = MusicDuration.Adjustable(5, 120, 30, exact = true),
        pricing = MusicPricing(perSecond = true, credits = 0.5),
    )

    @Test
    fun controlsFollowTheCapabilitiesInPanelOrder() {
        assertEquals(
            listOf(ParamKey.SIZE, ParamKey.QUALITY, ParamKey.COUNT, ParamKey.TRANSPARENT_BACKGROUND, ParamKey.SEED),
            ParamControls.forCapabilities(image, GenerationParams()).map { it.key },
        )
        assertEquals(
            listOf(ParamKey.ASPECT_RATIO, ParamKey.DURATION, ParamKey.RESOLUTION, ParamKey.AUDIO),
            ParamControls.forCapabilities(video, GenerationParams()).map { it.key },
        )
        assertEquals(
            listOf(ParamKey.DURATION, ParamKey.INSTRUMENTAL, ParamKey.LYRICS),
            ParamControls.forCapabilities(music, GenerationParams()).map { it.key },
        )
        assertEquals(emptyList(), ParamControls.forCapabilities(null, GenerationParams()))
    }

    @Test
    fun anInstrumentalHasNoLyricsControlAndAnInstrumentalOnlyModelNoToggle() {
        val instrumental = GenerationParams(mapOf(ParamKey.INSTRUMENTAL to ParamValue.Flag(true)))
        assertEquals(listOf(ParamKey.DURATION, ParamKey.INSTRUMENTAL), ParamControls.forCapabilities(music, instrumental).map { it.key })
        assertEquals(listOf(ParamKey.DURATION), ParamControls.forCapabilities(music.copy(vocals = false), GenerationParams()).map { it.key })
    }

    @Test
    fun settingTheDefaultClearsTheValue() {
        val size = ParamControls.forCapabilities(image, GenerationParams()).first { it.key == ParamKey.SIZE }
        val changed = GenerationParams().with(size, ParamValue.Text("1536x1024"))
        assertEquals(ParamValue.Text("1536x1024"), changed[ParamKey.SIZE])
        assertTrue(changed.with(size, ParamValue.Text("1024x1024")).isEmpty)
        assertEquals(ParamValue.Text("1024x1024"), GenerationParams().valueFor(size), "an unset control shows the default")
    }

    @Test
    fun rangesAcceptOnlyWholeStepsWithinBounds() {
        val duration = ParamControls.forCapabilities(video, GenerationParams()).first { it.key == ParamKey.DURATION }
        assertTrue(duration.accepts(ParamValue.Number(4.0)))
        assertFalse(duration.accepts(ParamValue.Number(5.0)))
        assertFalse(duration.accepts(ParamValue.Number(12.0)))
        assertFalse(duration.accepts(ParamValue.Text("4")))
    }

    @Test
    fun seedsAreNonNegativeWholeNumbersWithinThirtyTwoBits() {
        val seed = ParamControls.forCapabilities(image, GenerationParams()).first { it.key == ParamKey.SEED }
        assertTrue(seed.accepts(ParamValue.Number(0.0)))
        assertTrue(seed.accepts(ParamValue.Number(ParamControl.MAXIMUM_SEED)))
        assertFalse(seed.accepts(ParamValue.Number(-1.0)))
        assertFalse(seed.accepts(ParamValue.Number(1.5)))
        assertFalse(seed.accepts(ParamValue.Number(ParamControl.MAXIMUM_SEED + 1)))
    }

    @Test
    fun aModelSwitchKeepsWhatTheNewModelTakesAndNamesTheRest() {
        val params = GenerationParams(
            mapOf(
                ParamKey.ASPECT_RATIO to ParamValue.Text("9:16"),
                ParamKey.DURATION to ParamValue.Number(8.0),
                ParamKey.RESOLUTION to ParamValue.Text("1080p"),
            ),
        )
        val other = video.copy(duration = DurationRule.Discrete(listOf(4.0, 8.0)), resolutions = listOf("720p"), defaultDuration = 8.0)

        val (kept, dropped) = params.carriedTo(other)

        assertEquals(GenerationParams(mapOf(ParamKey.ASPECT_RATIO to ParamValue.Text("9:16"))), kept, "8s is the new default, so it is not kept")
        assertEquals(listOf(ParamKey.RESOLUTION), dropped)
    }

    @Test
    fun estimatesFollowTheListedPrices() {
        assertEquals(60, CreditEstimate.credits(video, GenerationParams()), "6s at 720p")
        assertEquals(
            100,
            CreditEstimate.credits(video, GenerationParams(mapOf(ParamKey.RESOLUTION to ParamValue.Text("1080p"), ParamKey.DURATION to ParamValue.Number(4.0)))),
        )
        assertEquals(15, CreditEstimate.credits(music, GenerationParams()), "30s at 0.5 a second")
        assertEquals(40, CreditEstimate.credits(music.copy(pricing = MusicPricing(perSecond = false, credits = 40.0)), GenerationParams()))
        assertEquals(18, CreditEstimate.credits(image, GenerationParams(mapOf(ParamKey.COUNT to ParamValue.Number(3.0)))))
        assertNull(
            CreditEstimate.credits(image, GenerationParams(mapOf(ParamKey.QUALITY to ParamValue.Text("high")))),
            "the listed image price holds only at the default quality and size",
        )
        assertNull(CreditEstimate.credits(video.copy(creditsPerSecond = null), GenerationParams()))
    }
}
