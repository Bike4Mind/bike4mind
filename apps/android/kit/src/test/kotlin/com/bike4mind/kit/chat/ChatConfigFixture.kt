package com.bike4mind.kit.chat

import com.bike4mind.client.B4MClientJson
import com.bike4mind.client.models.GetClientConfigResponse200

/** A client-config answer with just the model lists the chat model choice reads. Models are `id` or `id:type`. */
internal fun chatConfig(
    default: String,
    available: List<String>,
    recommended: List<String> = emptyList(),
    superseded: List<String>? = null,
): GetClientConfigResponse200 = B4MClientJson.decodeFromString(
    GetClientConfigResponse200.serializer(),
    chatConfigJson(default, available, recommended, superseded),
)

internal fun chatConfigJson(
    default: String,
    available: List<String>,
    recommended: List<String> = emptyList(),
    superseded: List<String>? = null,
): String {
    fun quoted(values: List<String>) = values.joinToString(",") { "\"$it\"" }
    val models = available.joinToString(",") { entry ->
        val id = entry.substringBefore('@')
        val type = if ('@' in entry) entry.substringAfter('@') else "text"
        """{"id":"$id","name":"$id","type":"$type","backend":"b","context_window":1,"max_output_tokens":1,"supports_streaming":true,
        "supports_thinking":false,"reasons_within_output_budget":false,"reasoning_efforts":[],"supports_tools":true,"supports_tool_search":false,
        "supports_tool_changes":false,"supports_assistant_prefill":false,"supports_vision":false}"""
    }
    val catalog = superseded?.let { ids ->
        val old = ids.joinToString(",") { """{"id":"$it","name":"$it","replacement_id":"r","replacement_name":"r"}""" }
        ""","catalog":{"models":[],"locked_models":[],"superseded_models":[$old],"model_list_revision":null,"catalog_unavailable":false}"""
    }.orEmpty()
    return """{"server":{"status":"ok","app_url":"https://x.test","support_email":null},
        "features":{"agents":false,"agent_mode":false,"artifacts":false,"data_lakes":false,"deep_research":false,"knowledge_base_search":false,
        "mcp_server":false,"custom_mcp_connectors":false,"mementos":false,"quest_master":false,"rapid_reply":false,"research_engine":false,
        "team_plan":false,"voice_sessions":false},
        "limits":{"max_upload_size_mb":1,"credits_enforced":false,"low_credits_threshold":1},
        "models":{"default_id":"$default","recommended_ids":[${quoted(recommended)}],"available":[$models]}$catalog}"""
}
