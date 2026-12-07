"""Generates the native clients' host protocol types from the checked-in JSON schema.

Input:  apps/desktop/protocol/host-protocol.schema.json (written by the desktop app's `protocol:schema`).
Output: one Swift file and one Kotlin file with the same types, method table and notification decoder,
        plus the recorded-message fixtures as test sources, so both platforms decode the same bytes.

Only the schema's `phoneSubset` is generated. Everything is derived from the schema: nothing here knows a
method by name. A payload the schema marks `x-structuralGuard` (or `additionalProperties: true`) is open:
its listed fields are typed and every other field is kept verbatim in `additionalFields`, so a host that
sends more than the schema lists loses nothing.

Usage (stdlib only, run with `python3 -I`):
  generate.py swift  --schema S --out FILE [--fixtures F --fixtures-out FILE]
  generate.py kotlin --schema S --out FILE [--fixtures F --fixtures-out FILE]
"""

import argparse
import json
import re
import sys
from pathlib import Path

# Friendly names for shapes that would otherwise be named after their path. A key is
# `<method>.<params|result>` followed by `.<property>` (array items marked `[]`) or `#<tag>` for a union
# branch. Shapes that are structurally identical are one type, so one alias names the whole group; two
# different aliases for one shape, an unused alias, or two shapes with one name all fail the build.
ALIASES = {
    "host/initialize.result.protocol": "ProtocolVersion",
    "host/info.result.account": "HostAccount",
    "session/list.result.sessions[]": "SessionSummary",
    "session/get.result.cursor": "EventCursor",
    "session/get.result.notices[]": "SessionNotice",
    "session/get.result.notices[].kind": "SessionNoticeKind",
    "session/statuses.result.statuses[]": "SessionStatusEntry",
    "session/event.params.event": "SessionEventPayload",
    "taskDecision/list.result.decisions[]": "TaskDecisionEntry",
    "taskDecision/list.result": "TaskDecisionList",
    "queue/list.result.queued[]": "QueuedTurn",
    "project/recent.result.folders[]": "RecentFolder",
    "draft/defaults.result.defaults": "DraftDefaults",
    "request/respond.params#approval": "ApprovalResponse",
    "request/respond.params#approval.answer": "ApprovalAnswer",
    "request/respond.params#taskDecision": "TaskDecisionResponse",
    "request/respond.params#taskDecision.answer": "TaskDecisionAnswer",
    "host/info.params": "EmptyParams",
    "host/info.result": "HostIdentity",
    "host/auth/status.result": "HostAccountState",
    "session/unsubscribe.params": "SessionIdParams",
    "session/create.result": "OkResult",
    "session/queueChanged.params.event": "QueueChangedEvent",
    "session/create.params": "SessionCreateParams",
}

SWIFT_KEYWORDS = {
    "associatedtype", "class", "deinit", "enum", "extension", "fileprivate", "func", "import", "init", "inout",
    "internal", "let", "open", "operator", "private", "precedencegroup", "protocol", "public", "rethrows",
    "static", "struct", "subscript", "typealias", "var", "break", "case", "catch", "continue", "default",
    "defer", "do", "else", "fallthrough", "for", "guard", "if", "in", "repeat", "return", "throw", "switch",
    "where", "while", "Any", "as", "false", "is", "nil", "self", "super", "throws", "true", "try", "Type",
}
KOTLIN_KEYWORDS = {
    "as", "break", "class", "continue", "do", "else", "false", "for", "fun", "if", "in", "interface", "is",
    "null", "object", "package", "return", "super", "this", "throw", "true", "try", "typealias", "typeof",
    "val", "var", "when", "while",
}
IDENT = re.compile(r"^[A-Za-z][A-Za-z0-9]*$")


class GenerationError(Exception):
    pass


def pascal(text):
    parts = [p for p in re.split(r"[^A-Za-z0-9]+", text) if p]
    return "".join(p[0].upper() + p[1:] for p in parts)


def camel(text):
    value = pascal(text)
    return value[0].lower() + value[1:]


# ---------------------------------------------------------------------------------------------- model


class Field:
    def __init__(self, wire, type_, required, nullable):
        self.wire, self.type, self.required, self.nullable = wire, type_, required, nullable

    @property
    def optional(self):
        return not self.required or self.nullable


class Shape:
    """A named type. kind is 'obj', 'enum' or 'union'."""

    def __init__(self, kind, signature):
        self.kind, self.signature = kind, signature
        self.paths = []
        self.name = None
        self.fields = []  # obj
        self.open = False  # obj
        self.values = []  # enum
        self.discriminator = None  # union
        self.branches = []  # union: (tag, Shape)


class Registry:
    def __init__(self):
        self.by_signature = {}
        self.ordered = []

    def intern(self, shape, path):
        existing = self.by_signature.get(shape.signature)
        if existing is None:
            self.by_signature[shape.signature] = shape
            self.ordered.append(shape)
            existing = shape
        existing.paths.append(path)
        return existing

    def assign_names(self):
        used = set()
        for shape in self.ordered:
            aliases = {ALIASES[p] for p in shape.paths if p in ALIASES}
            if len(aliases) > 1:
                raise GenerationError(f"one shape carries several aliases: {sorted(aliases)}")
            name = aliases.pop() if aliases else default_name(sorted(shape.paths)[0])
            # The clients' modules already own names like SessionSummary, so every wire type is Host-prefixed.
            shape.name = name if name.startswith("Host") else f"Host{name}"
        for shape in self.ordered:
            if shape.name in used:
                raise GenerationError(f"two different shapes are both named {shape.name}: add an alias")
            used.add(shape.name)
        unused = set(ALIASES) - {p for s in self.ordered for p in s.paths}
        if unused:
            raise GenerationError(f"aliases that match no shape: {sorted(unused)}")


def default_name(path):
    root, _, rest = path.partition(".")
    pieces = [pascal(root)]
    for part in re.split(r"[.#]", rest):
        pieces.append(pascal(part.replace("[]", "")))
    return "".join(pieces)


def sig(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":"))


def unwrap_nullable(schema):
    """Returns (schema without its null alternative, whether null was allowed)."""
    any_of = schema.get("anyOf")
    if any_of and len(any_of) == 2:
        nulls = [b for b in any_of if b.get("type") == "null"]
        if len(nulls) == 1:
            return [b for b in any_of if b.get("type") != "null"][0], True
    kind = schema.get("type")
    if isinstance(kind, list):
        rest = [k for k in kind if k != "null"]
        if len(rest) == 1 and len(kind) == 2:
            return {**schema, "type": rest[0]}, True
    return schema, False


# Keywords that either shape the generated types (handled below) or only constrain values the host already
# validates (ignored on purpose). Any other keyword could change a type, so it stops generation.
HANDLED_KEYWORDS = {"type", "properties", "required", "items", "enum", "const", "anyOf", "oneOf", "additionalProperties", "x-structuralGuard"}
IGNORED_KEYWORDS = {
    "minLength", "maxLength", "minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "minItems", "maxItems",
    "pattern", "format", "default", "contentEncoding", "description", "title",
}


def check_keywords(schema, path):
    unknown = set(schema) - HANDLED_KEYWORDS - IGNORED_KEYWORDS
    if unknown:
        raise GenerationError(f"{path}: unsupported schema keyword(s) {sorted(unknown)}")
    if isinstance(schema.get("additionalProperties"), dict):
        raise GenerationError(f"{path}: additionalProperties with a schema is not supported")
    if "oneOf" in schema and "properties" in schema:
        raise GenerationError(f"{path}: an object with both properties and oneOf is not supported")
    if "items" in schema and not isinstance(schema["items"], dict):
        raise GenerationError(f"{path}: items must be a single schema")


def is_open(schema):
    return schema.get("additionalProperties") is True or schema.get("x-structuralGuard") is True


def resolve(schema, path, registry):
    """Returns (type, nullable). A type is ('str'|'int'|'num'|'bool'|'json') or ('arr', T) or ('shape', Shape)."""
    schema, nullable = unwrap_nullable(schema)
    check_keywords(schema, path)
    if "oneOf" in schema:
        return ("shape", resolve_union(schema, path, registry)), nullable
    if "anyOf" in schema:
        raise GenerationError(f"{path}: anyOf other than <type> | null is not supported")
    if "enum" in schema:
        if schema.get("type") != "string" or not all(isinstance(v, str) for v in schema["enum"]):
            raise GenerationError(f"{path}: only string enums are supported")
        shape = Shape("enum", sig(["enum", schema["enum"]]))
        shape.values = list(schema["enum"])
        return ("shape", registry.intern(shape, path)), nullable
    kind = schema.get("type")
    if kind == "string":
        return ("str",), nullable
    if kind == "integer":
        return ("int",), nullable
    if kind == "number":
        return ("num",), nullable
    if kind == "boolean":
        return ("bool",), nullable
    if kind == "array":
        if "items" not in schema:
            return ("arr", ("json",)), nullable
        item, item_nullable = resolve(schema["items"], f"{path}[]", registry)
        if item_nullable:
            raise GenerationError(f"{path}: nullable array items are not supported")
        return ("arr", item), nullable
    if kind == "object":
        if "properties" not in schema:
            return ("json",), nullable
        return ("shape", resolve_object(schema, path, registry)), nullable
    if not schema:
        return ("json",), nullable
    raise GenerationError(f"{path}: unsupported schema {sig(schema)[:120]}")


def resolve_object(schema, path, registry, skip=()):
    required = set(schema.get("required", []))
    fields = []
    for wire, child in schema["properties"].items():
        if wire in skip:
            continue
        if not IDENT.match(wire):
            raise GenerationError(f"{path}.{wire}: property name is not a plain identifier")
        type_, nullable = resolve(child, f"{path}.{wire}", registry)
        fields.append(Field(wire, type_, wire in required, nullable))
    unknown_required = required - set(schema["properties"]) - set(skip)
    if unknown_required:
        raise GenerationError(f"{path}: required names an unlisted property {sorted(unknown_required)}")
    open_ = is_open(schema)
    signature = sig(["obj", open_, [[f.wire, type_signature(f.type), f.required, f.nullable] for f in fields]])
    shape = Shape("obj", signature)
    shape.fields, shape.open = fields, open_
    return registry.intern(shape, path)


def type_signature(type_):
    if type_[0] == "arr":
        return ["arr", type_signature(type_[1])]
    if type_[0] == "shape":
        return ["shape", type_[1].signature]
    return [type_[0]]


def resolve_union(schema, path, registry):
    branches = schema["oneOf"]
    tags = []
    for branch in branches:
        props = branch.get("properties", {})
        consts = {k: v["const"] for k, v in props.items() if isinstance(v, dict) and "const" in v}
        tags.append(consts)
    shared = set.intersection(*(set(t) for t in tags)) if tags else set()
    if len(shared) != 1:
        raise GenerationError(f"{path}: oneOf needs exactly one property that every branch fixes with const")
    discriminator = shared.pop()
    resolved = []
    for branch, consts in zip(branches, tags):
        tag = consts[discriminator]
        if is_open(branch):
            raise GenerationError(f"{path}#{tag}: an open union branch is not supported")
        resolved.append((tag, resolve_object(branch, f"{path}#{tag}", registry, skip=(discriminator,))))
    shape = Shape("union", sig(["union", discriminator, [[t, s.signature] for t, s in resolved]]))
    shape.discriminator, shape.branches = discriminator, resolved
    return registry.intern(shape, path)


# ----------------------------------------------------------------------------------------- collection


class Model:
    def __init__(self, schema):
        self.schema = schema
        self.registry = Registry()
        subset = schema["phoneSubset"]
        self.methods = []  # (wire, params type, result type, requires)
        for name in subset["methods"]:
            entry = schema["methods"][name]
            params = self.top(entry["params"], f"{name}.params")
            result = self.top(entry["result"], f"{name}.result")
            self.methods.append((name, params, result, entry.get("requires")))
        self.notifications = []
        for name in subset["notifications"]:
            entry = schema["notifications"][name]
            self.notifications.append((name, self.top(entry["params"], f"{name}.params")))
        self.registry.assign_names()

    def top(self, schema, path):
        type_, nullable = resolve(schema, path, self.registry)
        if nullable or type_[0] != "shape":
            raise GenerationError(f"{path}: a payload must be an object or a tagged union")
        return type_[1]


def method_identifier(wire):
    return camel(wire)


# -------------------------------------------------------------------------------------------- swift

SWIFT_PRIMITIVES = {"str": "String", "int": "Int", "num": "Double", "bool": "Bool", "json": "JSONValue"}


def swift_type(type_):
    if type_[0] == "arr":
        return f"[{swift_type(type_[1])}]"
    if type_[0] == "shape":
        return type_[1].name
    return SWIFT_PRIMITIVES[type_[0]]


def swift_ident(name):
    return f"`{name}`" if name in SWIFT_KEYWORDS else name


def swift_string(value):
    return json.dumps(value)


HEADER_SWIFT = """// Generated by scripts/host-protocol/generate.py from apps/desktop/protocol/host-protocol.schema.json.
// Do not edit by hand: regenerate with `make generate-host-protocol`.

import Foundation

"""


def swift_shape(shape):
    if shape.kind == "enum":
        return swift_enum(shape)
    if shape.kind == "union":
        return swift_union(shape)
    return swift_open_struct(shape) if shape.open else swift_closed_struct(shape)


def swift_decl_fields(shape):
    lines = []
    for f in shape.fields:
        lines.append(f"  public var {swift_ident(f.wire)}: {swift_type(f.type)}{'?' if f.optional else ''}")
    if shape.open:
        lines.append("  /// Every field the schema does not list, exactly as the host sent it.")
        lines.append("  public var additionalFields: [String: JSONValue]")
    return lines


def swift_init(shape):
    params = [
        f"{swift_ident(f.wire)}: {swift_type(f.type)}{'?' if f.optional else ''}{' = nil' if f.optional else ''}"
        for f in shape.fields
    ]
    if shape.open:
        params.append("additionalFields: [String: JSONValue] = [:]")
    body = [f"    self.{swift_ident(f.wire)} = {swift_ident(f.wire)}" for f in shape.fields]
    if shape.open:
        body.append("    self.additionalFields = additionalFields")
    return [f"  public init({', '.join(params)}) {{", *body, "  }"]


def swift_closed_struct(shape):
    lines = [f"public struct {shape.name}: Codable, Hashable, Sendable {{", *swift_decl_fields(shape)]
    lines += ["", *swift_init(shape)] if shape.fields else ["  public init() {}"]
    lines.append("}")
    return lines


def swift_open_struct(shape):
    lines = [f"public struct {shape.name}: Codable, Hashable, Sendable {{", *swift_decl_fields(shape), ""]
    lines += swift_init(shape)
    keys = ", ".join(swift_string(f.wire) for f in shape.fields)
    lines += ["", f"  private static let knownKeys: Set<String> = [{keys}]", ""]
    lines.append("  public init(from decoder: any Decoder) throws {")
    lines.append("    let container = try decoder.container(keyedBy: HostDynamicKey.self)")
    for f in shape.fields:
        key = f".named({swift_string(f.wire)})"
        method = "decodeIfPresent" if f.optional else "decode"
        lines.append(f"    {swift_ident(f.wire)} = try container.{method}({swift_type(f.type)}.self, forKey: {key})")
    lines.append("    var rest: [String: JSONValue] = [:]")
    lines.append("    for key in container.allKeys where !Self.knownKeys.contains(key.stringValue) {")
    lines.append("      rest[key.stringValue] = try container.decode(JSONValue.self, forKey: key)")
    lines.append("    }")
    lines.append("    additionalFields = rest")
    lines.append("  }")
    lines += ["", "  public func encode(to encoder: any Encoder) throws {"]
    lines.append("    var container = encoder.container(keyedBy: HostDynamicKey.self)")
    lines.append("    for (name, value) in additionalFields where !Self.knownKeys.contains(name) {")
    lines.append("      try container.encode(value, forKey: .named(name))")
    lines.append("    }")
    for f in shape.fields:
        key = f".named({swift_string(f.wire)})"
        method = "encodeIfPresent" if f.optional else "encode"
        lines.append(f"    try container.{method}({swift_ident(f.wire)}, forKey: {key})")
    lines += ["  }", "}"]
    return lines


def enum_member(value):
    ident = camel(value)
    if not ident or not ident[0].isalpha():
        raise GenerationError(f"enum value {value!r} has no identifier form")
    return ident


def swift_enum(shape):
    lines = [
        "/// An open enum: a value this client does not know still decodes, and encodes back unchanged.",
        f"public struct {shape.name}: RawRepresentable, Codable, Hashable, Sendable {{",
        "  public let rawValue: String",
        "",
        "  public init(rawValue: String) {",
        "    self.rawValue = rawValue",
        "  }",
        "",
    ]
    for value in shape.values:
        lines.append(f"  public static let {swift_ident(enum_member(value))} = {shape.name}(rawValue: {swift_string(value)})")
    lines += [
        "",
        "  public init(from decoder: any Decoder) throws {",
        "    rawValue = try decoder.singleValueContainer().decode(String.self)",
        "  }",
        "",
        "  public func encode(to encoder: any Encoder) throws {",
        "    var container = encoder.singleValueContainer()",
        "    try container.encode(rawValue)",
        "  }",
        "}",
    ]
    return lines


def swift_union(shape):
    disc = swift_string(shape.discriminator)
    lines = [f"public enum {shape.name}: Codable, Hashable, Sendable {{"]
    for tag, branch in shape.branches:
        lines.append(f"  case {swift_ident(camel(tag))}({branch.name})")
    lines += ["", "  public init(from decoder: any Decoder) throws {"]
    lines.append("    let container = try decoder.container(keyedBy: HostDynamicKey.self)")
    lines.append(f"    let tag = try container.decode(String.self, forKey: .named({disc}))")
    lines.append("    switch tag {")
    for tag, branch in shape.branches:
        lines.append(f"    case {swift_string(tag)}: self = .{swift_ident(camel(tag))}(try {branch.name}(from: decoder))")
    lines.append("    default:")
    lines.append("      throw DecodingError.dataCorruptedError(")
    lines.append(f"        forKey: .named({disc}), in: container, debugDescription: \"Unknown {shape.name} tag \\(tag)\")")
    lines += ["    }", "  }", "", "  public func encode(to encoder: any Encoder) throws {"]
    lines.append("    var container = encoder.container(keyedBy: HostDynamicKey.self)")
    lines.append("    switch self {")
    for tag, _ in shape.branches:
        lines.append(f"    case .{swift_ident(camel(tag))}(let value):")
        lines.append(f"      try container.encode({swift_string(tag)}, forKey: .named({disc}))")
        lines.append("      try value.encode(to: encoder)")
    lines += ["    }", "  }", "}"]
    return lines


def swift_requirement(requires):
    if not requires:
        return ""
    return f", requirement: HostMethodRequirement(capability: {swift_string(requires['capability'])}, sinceMinor: {requires['sinceMinor']})"


def swift_output(model, fixtures):
    schema = model.schema
    out = [HEADER_SWIFT.rstrip("\n"), ""]
    out.append("/// The protocol revision this file was generated from.")
    out.append("public enum HostProtocolInfo {")
    out.append(f"  public static let major = {schema['protocol']['major']}")
    out.append(f"  public static let minor = {schema['protocol']['minor']}")
    out.append("}")
    out += ["", "/// Every capability name the host protocol defines. A client declares none (see `HostMethod.requirement`).", "public enum HostCapability {"]
    for name in schema["capabilities"]:
        out.append(f"  public static let {swift_ident(camel(name))} = {swift_string(name)}")
    out += ["}", "", "/// The error codes a host answers with."]
    out.append("public enum HostErrorCode {")
    for name, code in schema["errorCodes"].items():
        out.append(f"  public static let {swift_ident(name)} = {code}")
    out += ["}", ""]
    for shape in model.registry.ordered:
        out += swift_shape(shape) + [""]
    out.append("/// Typed descriptors of the methods a phone calls.")
    out.append("public enum HostMethods {")
    for name, params, result, requires in model.methods:
        out.append(
            f"  public static let {swift_ident(method_identifier(name))} = "
            f"HostMethod<{params.name}, {result.name}>(name: {swift_string(name)}{swift_requirement(requires)})"
        )
    out += ["}", "", "/// A notification a host pushes, decoded by its method name. A method this client does not know is `unknown`.",
            "public enum HostNotificationEvent: Sendable, Equatable {"]
    for name, params in model.notifications:
        out.append(f"  case {swift_ident(camel(name))}({params.name})")
    out.append("  case unknown(method: String, params: JSONValue?)")
    out += ["", "  public static func decode(method: String, params: JSONValue?) throws -> HostNotificationEvent {", "    switch method {"]
    for name, params in model.notifications:
        out.append(f"    case {swift_string(name)}:")
        out.append(f"      return .{swift_ident(camel(name))}(try HostPayload.decode({params.name}.self, method: method, from: params))")
    out += ["    default:", "      return .unknown(method: method, params: params)", "    }", "  }", "}"]
    return "\n".join(out) + "\n"


def swift_fixtures(fixtures):
    out = ["// Generated by scripts/host-protocol/generate.py from scripts/host-protocol/fixtures.json.",
           "// Do not edit by hand: regenerate with `make generate-host-protocol`.", "",
           "/// Synthetic host messages, one JSON-RPC message each. Both native clients decode these exact bytes.",
           "enum HostProtocolFixtures {"]
    for name, text in fixtures:
        if '"""#' in text:
            raise GenerationError(f"fixture {name} contains a raw-string terminator")
        out.append(f'  static let {swift_ident(name)} = #"""\n{text}\n"""#')
    out.append("}")
    return "\n".join(out) + "\n"


# ------------------------------------------------------------------------------------------- kotlin

KOTLIN_PRIMITIVES = {"str": "String", "int": "Long", "num": "Double", "bool": "Boolean", "json": "JsonElement"}


def kotlin_type(type_):
    if type_[0] == "arr":
        return f"List<{kotlin_type(type_[1])}>"
    if type_[0] == "shape":
        return type_[1].name
    return KOTLIN_PRIMITIVES[type_[0]]


def screaming(name):
    return re.sub(r"(?<=[a-z0-9])(?=[A-Z])", "_", name).upper()


def kotlin_ident(name):
    return f"`{name}`" if name in KOTLIN_KEYWORDS else name


def kotlin_string(value):
    return '"' + value.replace("\\", "\\\\").replace('"', '\\"').replace("$", "\\$") + '"'


HEADER_KOTLIN = """// Generated by scripts/host-protocol/generate.py from apps/desktop/protocol/host-protocol.schema.json.
// Do not edit by hand: regenerate with `make generate-host-protocol`.

@file:Suppress("unused")

package com.bike4mind.kit.hostprotocol

import kotlinx.serialization.KSerializer
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlin.jvm.JvmInline

"""


def kotlin_shape(shape):
    if shape.kind == "enum":
        return kotlin_enum(shape)
    if shape.kind == "union":
        return kotlin_union(shape)
    return kotlin_open_class(shape) if shape.open else kotlin_closed_class(shape)


def kotlin_params(shape, with_extras):
    lines = []
    for f in shape.fields:
        suffix = " = null" if f.optional else ""
        lines.append(f"    val {kotlin_ident(f.wire)}: {kotlin_type(f.type)}{'?' if f.optional else ''}{suffix},")
    if with_extras:
        lines.append("    /** Every field the schema does not list, exactly as the host sent it. */")
        lines.append("    val additionalFields: JsonObject = JsonObject(emptyMap()),")
    return lines


def kotlin_closed_class(shape):
    if not shape.fields:
        return ["@Serializable", f"class {shape.name} {{", f"    override fun equals(other: Any?) = other is {shape.name}", "    override fun hashCode() = 0", f"    override fun toString() = \"{shape.name}()\"", "}"]
    return ["@Serializable", f"data class {shape.name}(", *kotlin_params(shape, False), ")"]


def kotlin_open_class(shape):
    name = shape.name
    keys = ", ".join(kotlin_string(f.wire) for f in shape.fields)
    lines = ["@Serializable(with = " + name + ".Serializer::class)", f"data class {name}("]
    lines += kotlin_params(shape, True)
    lines.append(") {")
    lines.append(f"    object Serializer : OpenObjectSerializer<{name}>({kotlin_string(name)}, setOf({keys})) {{")
    lines.append(f"        override fun fromObject(obj: JsonObject) = {name}(")
    for f in shape.fields:
        call = "optionalField" if f.optional else "requiredField"
        lines.append(f"            {kotlin_ident(f.wire)} = obj.{call}<{kotlin_type(f.type)}>({kotlin_string(f.wire)}),")
    lines.append("            additionalFields = unknownFields(obj),")
    lines.append("        )")
    lines.append("")
    lines.append(f"        override fun toObject(value: {name}) = buildJsonObject {{")
    lines.append("            putUnknownFields(value.additionalFields)")
    for f in shape.fields:
        lines.append(f"            putField({kotlin_string(f.wire)}, value.{kotlin_ident(f.wire)})")
    lines.append("        }")
    lines.append("    }")
    lines.append("}")
    return lines


def kotlin_enum(shape):
    lines = [
        "/** An open enum: a value this client does not know still decodes, and encodes back unchanged. */",
        "@Serializable",
        "@JvmInline",
        f"value class {shape.name}(val value: String) {{",
        "    companion object {",
    ]
    for value in shape.values:
        lines.append(f"        val {pascal(value)} = {shape.name}({kotlin_string(value)})")
    lines += ["    }", "}"]
    return lines


def kotlin_union(shape):
    name = shape.name
    lines = [f"@Serializable(with = {name}.Serializer::class)", f"sealed interface {name} {{"]
    for tag, branch in shape.branches:
        lines.append(f"    data class {pascal(tag)}(val value: {branch.name}) : {name}")
    lines += ["", f"    object Serializer : KSerializer<{name}> by TaggedUnionSerializer<{name}>({kotlin_string(name)}, {kotlin_string(shape.discriminator)}, listOf("]
    for tag, branch in shape.branches:
        lines.append(f"        TaggedUnionSerializer.Branch<{name}, {branch.name}>({kotlin_string(tag)}, {branch.name}.serializer(), {{ {name}.{pascal(tag)}(it) }}, {{ (it as? {name}.{pascal(tag)})?.value }}),")
    lines += ["    ))", "}"]
    return lines


def kotlin_requirement(requires):
    if not requires:
        return ""
    return f", HostMethodRequirement({kotlin_string(requires['capability'])}, {requires['sinceMinor']})"


def kotlin_output(model):
    schema = model.schema
    out = [HEADER_KOTLIN.rstrip("\n"), ""]
    out += ["/** The protocol revision this file was generated from. */", "object HostProtocolInfo {",
            f"    const val MAJOR = {schema['protocol']['major']}", f"    const val MINOR = {schema['protocol']['minor']}", "}", ""]
    out += ["/** Every capability name the host protocol defines. A client declares none (see [HostMethod.requirement]). */", "object HostCapability {"]
    for name in schema["capabilities"]:
        out.append(f"    const val {screaming(name)} = {kotlin_string(name)}")
    out += ["}", "", "/** The error codes a host answers with. */", "object HostErrorCode {"]
    for name, code in schema["errorCodes"].items():
        out.append(f"    const val {screaming(name)} = {code}")
    out += ["}", ""]
    for shape in model.registry.ordered:
        out += kotlin_shape(shape) + [""]
    out += ["/** Typed descriptors of the methods a phone calls. */", "object HostMethods {"]
    for name, params, result, requires in model.methods:
        out.append(
            f"    val {kotlin_ident(method_identifier(name))} = "
            f"HostMethod({kotlin_string(name)}, {params.name}.serializer(), {result.name}.serializer(){kotlin_requirement(requires)})"
        )
    out += ["}", "", "/** A notification a host pushes, decoded by its method name. A method this client does not know is [Unknown]. */",
            "sealed interface HostNotificationEvent {"]
    for name, params in model.notifications:
        out.append(f"    data class {pascal(name)}(val params: {params.name}) : HostNotificationEvent")
    out += ["    data class Unknown(val method: String, val params: JsonElement?) : HostNotificationEvent", "",
            "    companion object {", "        fun decode(method: String, params: JsonElement?): HostNotificationEvent = when (method) {"]
    for name, params in model.notifications:
        out.append(f"            {kotlin_string(name)} -> {pascal(name)}(HostPayload.decode({params.name}.serializer(), method, params))")
    out += ["            else -> Unknown(method, params)", "        }", "    }", "}"]
    return "\n".join(out) + "\n"


def kotlin_fixtures(fixtures):
    out = ["// Generated by scripts/host-protocol/generate.py from scripts/host-protocol/fixtures.json.",
           "// Do not edit by hand: regenerate with `make generate-host-protocol`.", "",
           "package com.bike4mind.kit.hostprotocol", "",
           "/** Synthetic host messages, one JSON-RPC message each. Both native clients decode these exact bytes. */",
           "object HostProtocolFixtures {"]
    for name, text in fixtures:
        if '"""' in text or "$" in text:
            raise GenerationError(f"fixture {name} contains a raw-string terminator or a dollar sign")
        out.append(f'    val {kotlin_ident(name)} = """{text}"""')
    out.append("}")
    return "\n".join(out) + "\n"


# ----------------------------------------------------------------------------------------------- main


def load_fixtures(path):
    document = json.loads(Path(path).read_text())
    seen = set()
    fixtures = []
    for entry in document["fixtures"]:
        name = entry["name"]
        if not IDENT.match(name) or name in seen:
            raise GenerationError(f"fixture name {name!r} is not a unique identifier")
        seen.add(name)
        fixtures.append((name, json.dumps(entry["message"], separators=(",", ":"), ensure_ascii=True)))
    return fixtures


def write(path, text):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text)


def main(argv):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("target", choices=["swift", "kotlin"])
    parser.add_argument("--schema", required=True)
    parser.add_argument("--out", required=True)
    parser.add_argument("--fixtures")
    parser.add_argument("--fixtures-out")
    args = parser.parse_args(argv)
    if bool(args.fixtures) != bool(args.fixtures_out):
        parser.error("--fixtures and --fixtures-out go together")
    try:
        model = Model(json.loads(Path(args.schema).read_text()))
        if args.target == "swift":
            write(args.out, swift_output(model, None))
        else:
            write(args.out, kotlin_output(model))
        if args.fixtures:
            fixtures = load_fixtures(args.fixtures)
            write(args.fixtures_out, swift_fixtures(fixtures) if args.target == "swift" else kotlin_fixtures(fixtures))
    except GenerationError as error:
        print(f"generate.py: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
