package com.bike4mind.kit.studio

import java.io.IOException
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest

@OptIn(ExperimentalCoroutinesApi::class)
class StudioModelCatalogTest {
    private val gpt = GenerationModel("gpt-image-2", "GPT Image 2")
    private val flux = GenerationModel("flux-3-image", "FLUX 3")
    private var clock = 0L
    private var user: String? = "u1"
    private val api = FakeStudioApi().apply { models[GenerationKind.IMAGE] = listOf(gpt) }
    private val catalog = StudioModelCatalog(api::models, { user }, now = { clock })

    @Test
    fun aFreshListIsNotFetchedAgainUntilItAgesOrIsForced() = runTest {
        catalog.refresh(GenerationKind.IMAGE)
        catalog.refresh(GenerationKind.IMAGE)
        assertEquals(listOf(gpt), catalog.lists.value[GenerationKind.IMAGE])
        assertEquals(1, api.modelCalls.size)

        catalog.refresh(GenerationKind.IMAGE, force = true)
        assertEquals(2, api.modelCalls.size)

        clock += StudioModelCatalog.DEFAULT_MAX_AGE_MILLIS
        api.models[GenerationKind.IMAGE] = listOf(gpt, flux)
        catalog.refresh(GenerationKind.IMAGE)
        assertEquals(listOf(gpt, flux), catalog.lists.value[GenerationKind.IMAGE])
    }

    @Test
    fun aFailedOrEmptyLoadKeepsTheStaleList() = runTest {
        catalog.refresh(GenerationKind.IMAGE)
        api.modelsFailure = IOException("offline")
        catalog.refresh(GenerationKind.IMAGE, force = true)
        assertEquals(listOf(gpt), catalog.lists.value[GenerationKind.IMAGE])

        api.modelsFailure = null
        api.models[GenerationKind.IMAGE] = emptyList()
        catalog.refresh(GenerationKind.IMAGE, force = true)
        assertEquals(listOf(gpt), catalog.lists.value[GenerationKind.IMAGE])
    }

    @Test
    fun anotherAccountNeverSeesTheFirstOnesLists() = runTest {
        catalog.refresh(GenerationKind.IMAGE)
        user = "u2"
        api.modelsFailure = IOException("offline")
        catalog.refresh(GenerationKind.IMAGE)
        assertNull(catalog.lists.value[GenerationKind.IMAGE])
    }

    @Test
    fun nobodySignedInLoadsNothing() = runTest {
        user = null
        catalog.refresh(GenerationKind.IMAGE)
        assertEquals(emptyList(), api.modelCalls)
    }

    @Test
    fun aLoadStillRunningWhenTheSessionEndsStoresNothing() = runTest {
        val gate = CompletableDeferred<Unit>()
        api.modelGate = gate
        launch { catalog.refresh(GenerationKind.IMAGE) }
        runCurrent()

        catalog.invalidate()
        gate.complete(Unit)
        runCurrent()

        assertNull(catalog.lists.value[GenerationKind.IMAGE])
    }
}
