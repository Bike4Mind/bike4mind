package com.bike4mind.kit.studio

import kotlinx.coroutines.CompletableDeferred

/** Scripted StudioApi: per-kind model lists, per-job status answers in order, and a record of what was asked. */
class FakeStudioApi : StudioApi {
    val models = mutableMapOf<GenerationKind, List<GenerationModel>>()
    var modelsFailure: Exception? = null
    var modelGate: CompletableDeferred<Unit>? = null
    val modelCalls = mutableListOf<GenerationKind>()

    var generateFailure: Exception? = null
    var jobIds = listOf("j1")
    val generated = mutableListOf<GenerationRequest>()

    /** Answers per job id, used in order; the last one repeats. An Exception answer is thrown. */
    val statuses = mutableMapOf<String, MutableList<Any>>()
    val statusCalls = mutableListOf<String>()
    val cancelled = mutableListOf<String>()

    override suspend fun models(kind: GenerationKind): List<GenerationModel> {
        modelCalls += kind
        modelGate?.await()
        modelsFailure?.let { throw it }
        return models[kind].orEmpty()
    }

    override suspend fun generate(request: GenerationRequest, startedAt: Long): List<GenerationHandle> {
        generateFailure?.let { throw it }
        generated += request
        return jobIds.map { GenerationHandle(request.kind, it, request.prompt, startedAt, request.modelId, request.params) }
    }

    var editFailure: Exception? = null
    val edits = mutableListOf<ImageEditRequest>()

    override suspend fun editImage(request: ImageEditRequest, startedAt: Long): GenerationHandle {
        editFailure?.let { throw it }
        edits += request
        return GenerationHandle(GenerationKind.IMAGE, jobIds.first(), request.summaryPrompt, startedAt, request.modelId)
    }

    var sceneFailure: Exception? = null
    val scenes = mutableListOf<SceneRequest>()

    override suspend fun composeScene(request: SceneRequest, startedAt: Long): GenerationHandle {
        sceneFailure?.let { throw it }
        scenes += request
        return GenerationHandle(GenerationKind.SCENE, jobIds.first(), request.label, startedAt)
    }

    override suspend fun status(handle: GenerationHandle): GenerationStatus {
        statusCalls += handle.id
        val answers = statuses[handle.id] ?: return GenerationStatus(GenerationPhase.Running(null))
        val answer = if (answers.size > 1) answers.removeAt(0) else answers.first()
        if (answer is Exception) throw answer
        return answer as GenerationStatus
    }

    override suspend fun cancel(handle: GenerationHandle) {
        cancelled += handle.id
    }
}

class MemoryGenerationStore(var handles: List<GenerationHandle> = emptyList()) : GenerationStore {
    override suspend fun load(): List<GenerationHandle> = handles

    override suspend fun save(handles: List<GenerationHandle>) {
        this.handles = handles
    }
}
