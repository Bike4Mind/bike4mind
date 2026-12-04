//! Generates `apps/desktop/protocol/secure-channel-vectors.json`.
//!
//! Every byte in the output comes from implementations independent of the TypeScript, Swift and
//! Kotlin code under test: Noise handshakes and transport messages (rekey included) from `snow`,
//! the cipher-level, intro and sealed-message vectors from the RustCrypto crates. The published
//! cacophony / noise-c vectors passed on the command line are replayed through `snow` before they
//! are copied in. See ../README.md for the format and how to regenerate.

use aes_gcm::aead::{Aead, KeyInit, Payload};
use aes_gcm::{Aes256Gcm, Key, Nonce};
use hkdf::Hkdf;
use hmac::{Hmac, Mac};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use snow::{Builder, HandshakeState, TransportState};
use x25519_dalek::{PublicKey, StaticSecret};

const MAX_RECORD_DATA: usize = 65_518;
const MAX_NOISE_MESSAGE: usize = 65_535;
const RECORDS_PER_REKEY: u64 = 65_536;
const MAX_ENVELOPE: usize = 16 * 1024 * 1024;
const XX: &str = "Noise_XX_25519_AESGCM_SHA256";
const XX_PSK3: &str = "Noise_XXpsk3_25519_AESGCM_SHA256";
const HOST_ID: &str = "3f1c2a9e-7b4d-4e8a-9c1f-5a6b7c8d9e0f";
const OTHER_HOST_ID: &str = "0b7e6d5c-4a3b-4c2d-8e1f-9a8b7c6d5e4f";
const INLINE_RECORD_LIMIT: usize = 512;

fn sha256(parts: &[&[u8]]) -> [u8; 32] {
    let mut hash = Sha256::new();
    for part in parts {
        hash.update(part);
    }
    hash.finalize().into()
}

/// Every key in the file: SHA-256 of a fixed label, so anyone can re-derive them.
fn key(label: &str) -> [u8; 32] {
    sha256(&[b"b4m-secure-channel-vectors/1/", label.as_bytes()])
}

fn public(private: &[u8; 32]) -> [u8; 32] {
    PublicKey::from(&StaticSecret::from(*private)).to_bytes()
}

fn hx(bytes: &[u8]) -> String {
    hex::encode(bytes)
}

/// Envelope `index`'s bytes: byte `i` is `(i + 7 * index) mod 251`.
fn envelope_bytes(length: usize, index: usize) -> Vec<u8> {
    (0..length).map(|i| ((i + 7 * index) % 251) as u8).collect()
}

fn stream_hash(records: &[Vec<u8>]) -> [u8; 32] {
    let mut hash = Sha256::new();
    for record in records {
        hash.update((record.len() as u32).to_be_bytes());
        hash.update(record);
    }
    hash.finalize().into()
}

// ---------------------------------------------------------------------------------------------
// Handshakes (snow)

struct Party {
    static_key: [u8; 32],
    ephemeral: [u8; 32],
}

struct HandshakeRun {
    messages: Vec<(Vec<u8>, Vec<u8>)>,
    handshake_hash: Vec<u8>,
    initiator: TransportState,
    responder: TransportState,
}

fn builder<'a>(protocol: &str, prologue: &'a [u8], party: &'a Party, psk: Option<&'a [u8; 32]>) -> Builder<'a> {
    let mut builder = Builder::new(protocol.parse().expect("protocol name"))
        .local_private_key(&party.static_key)
        .expect("static key")
        .prologue(prologue)
        .expect("prologue")
        .fixed_ephemeral_key_for_testing_only(&party.ephemeral);
    if let Some(psk) = psk {
        builder = builder.psk(3, psk).expect("psk");
    }
    builder
}

fn new_pair(
    protocol: &str,
    init_prologue: &[u8],
    resp_prologue: &[u8],
    init: &Party,
    resp: &Party,
    init_psk: Option<&[u8; 32]>,
    resp_psk: Option<&[u8; 32]>,
) -> (HandshakeState, HandshakeState) {
    (
        builder(protocol, init_prologue, init, init_psk).build_initiator().expect("initiator"),
        builder(protocol, resp_prologue, resp, resp_psk).build_responder().expect("responder"),
    )
}

fn run_handshake(
    protocol: &str,
    prologue: &[u8],
    init: &Party,
    resp: &Party,
    psk: Option<&[u8; 32]>,
    payloads: &[&[u8]; 3],
) -> HandshakeRun {
    let (mut initiator, mut responder) = new_pair(protocol, prologue, prologue, init, resp, psk, psk);
    let mut messages = Vec::new();
    let mut buffer = vec![0u8; MAX_NOISE_MESSAGE];
    let mut out = vec![0u8; MAX_NOISE_MESSAGE];
    for (index, payload) in payloads.iter().enumerate() {
        let (writer, reader) = if index % 2 == 0 {
            (&mut initiator, &mut responder)
        } else {
            (&mut responder, &mut initiator)
        };
        let length = writer.write_message(payload, &mut buffer).expect("write");
        let read = reader.read_message(&buffer[..length], &mut out).expect("read");
        assert_eq!(&out[..read], *payload);
        messages.push((payload.to_vec(), buffer[..length].to_vec()));
    }
    let handshake_hash = initiator.get_handshake_hash().to_vec();
    assert_eq!(handshake_hash, responder.get_handshake_hash());
    HandshakeRun {
        messages,
        handshake_hash,
        initiator: initiator.into_transport_mode().expect("transport"),
        responder: responder.into_transport_mode().expect("transport"),
    }
}

fn messages_json(messages: &[(Vec<u8>, Vec<u8>)]) -> Value {
    Value::Array(
        messages
            .iter()
            .map(|(payload, ciphertext)| json!({ "payload": hx(payload), "ciphertext": hx(ciphertext) }))
            .collect(),
    )
}

// ---------------------------------------------------------------------------------------------
// Records over a snow transport

/// One direction of an established channel, applying the record and rekey rules.
struct Direction<'a> {
    sender: &'a mut TransportState,
    receiver: &'a mut TransportState,
    sent: u64,
}

impl Direction<'_> {
    fn encrypt_record(&mut self, plaintext: &[u8]) -> Vec<u8> {
        if self.sent > 0 && self.sent % RECORDS_PER_REKEY == 0 {
            self.sender.rekey_outgoing();
            self.receiver.rekey_incoming();
        }
        let mut buffer = vec![0u8; plaintext.len() + 16];
        let length = self.sender.write_message(plaintext, &mut buffer).expect("transport write");
        let mut out = vec![0u8; length];
        let read = self.receiver.read_message(&buffer[..length], &mut out).expect("transport read");
        assert_eq!(&out[..read], plaintext);
        self.sent += 1;
        buffer.truncate(length);
        buffer
    }

    fn send_envelope(&mut self, envelope: &[u8]) -> Vec<Vec<u8>> {
        let mut records = Vec::new();
        let mut offset = 0;
        loop {
            let end = (offset + MAX_RECORD_DATA).min(envelope.len());
            let mut plaintext = vec![if end == envelope.len() { 1u8 } else { 0u8 }];
            plaintext.extend_from_slice(&envelope[offset..end]);
            records.push(self.encrypt_record(&plaintext));
            offset = end;
            if offset >= envelope.len() {
                return records;
            }
        }
    }
}

fn envelope_json(length: usize, index: usize, records: &[Vec<u8>]) -> Value {
    let mut entry = json!({
        "length": length,
        "patternIndex": index,
        "recordCount": records.len(),
        "recordLengths": records.iter().map(|r| r.len()).collect::<Vec<_>>(),
        "recordsSha256": hx(&stream_hash(records)),
    });
    if records.iter().map(|r| r.len()).sum::<usize>() <= INLINE_RECORD_LIMIT {
        entry["records"] = Value::Array(records.iter().map(|r| Value::String(hx(r))).collect());
    }
    entry
}

// ---------------------------------------------------------------------------------------------
// Cipher, intro and sealed vectors (RustCrypto)

fn noise_nonce(counter: u64) -> [u8; 12] {
    let mut nonce = [0u8; 12];
    nonce[4..].copy_from_slice(&counter.to_be_bytes());
    nonce
}

fn aead(key: &[u8; 32], counter: u64, ad: &[u8], plaintext: &[u8]) -> Vec<u8> {
    Aes256Gcm::new(Key::<Aes256Gcm>::from_slice(key))
        .encrypt(Nonce::from_slice(&noise_nonce(counter)), Payload { msg: plaintext, aad: ad })
        .expect("aead")
}

fn noise_rekey(key: &[u8; 32]) -> [u8; 32] {
    let mut next = [0u8; 32];
    next.copy_from_slice(&aead(key, u64::MAX, &[], &[0u8; 32])[..32]);
    next
}

fn intro(intro_secret: &[u8; 32], host_id: &str, host_public: &[u8; 32], key_epoch: u64) -> Vec<u8> {
    assert!(key_epoch >= 1, "key epochs start at 1");
    let mut mac = <Hmac<Sha256> as Mac>::new_from_slice(intro_secret).expect("hmac key");
    mac.update(b"b4m-intro/2");
    mac.update(host_id.as_bytes());
    mac.update(host_public);
    mac.update(&key_epoch.to_be_bytes());
    mac.finalize().into_bytes().to_vec()
}

fn x25519(private: &[u8; 32], public: &[u8; 32]) -> [u8; 32] {
    let shared = StaticSecret::from(*private).diffie_hellman(&PublicKey::from(*public)).to_bytes();
    assert!(shared != [0u8; 32], "all-zero DH output");
    shared
}

fn seal(host_id: &str, host_static: &[u8; 32], recipient_public: &[u8; 32], ephemeral: &[u8; 32], plaintext: &[u8]) -> Vec<u8> {
    let ephemeral_public = public(ephemeral);
    let host_public = public(host_static);
    let mut ikm = x25519(ephemeral, recipient_public).to_vec();
    ikm.extend_from_slice(&x25519(host_static, recipient_public));
    let mut info = b"b4m-sealed/1".to_vec();
    info.extend_from_slice(host_id.as_bytes());
    info.extend_from_slice(&ephemeral_public);
    info.extend_from_slice(&host_public);
    info.extend_from_slice(recipient_public);
    let mut sealed_key = [0u8; 32];
    Hkdf::<Sha256>::new(None, &ikm).expand(&info, &mut sealed_key).expect("hkdf");
    let mut out = ephemeral_public.to_vec();
    out.extend(aead(&sealed_key, 0, &[], plaintext));
    out
}

// ---------------------------------------------------------------------------------------------
// Published vectors, replayed through snow before inclusion

fn unhex(value: &Value) -> Vec<u8> {
    hex::decode(value.as_str().expect("hex string")).expect("hex")
}

fn key32(value: &Value) -> [u8; 32] {
    unhex(value).try_into().expect("32-byte key")
}

fn replay_published(vector: &Value) {
    let protocol = vector["protocol_name"].as_str().or(vector["name"].as_str()).expect("name");
    let psk = |field: &str| vector.get(field).and_then(|p| p.as_array()).map(|p| key32(&p[0]));
    let (init_psk, resp_psk) = (psk("init_psks"), psk("resp_psks"));
    let init = Party { static_key: key32(&vector["init_static"]), ephemeral: key32(&vector["init_ephemeral"]) };
    let resp = Party { static_key: key32(&vector["resp_static"]), ephemeral: key32(&vector["resp_ephemeral"]) };
    let (init_prologue, resp_prologue) = (unhex(&vector["init_prologue"]), unhex(&vector["resp_prologue"]));
    let (mut initiator, mut responder) =
        new_pair(protocol, &init_prologue, &resp_prologue, &init, &resp, init_psk.as_ref(), resp_psk.as_ref());
    let messages = vector["messages"].as_array().expect("messages");
    let mut buffer = vec![0u8; MAX_NOISE_MESSAGE];
    let mut out = vec![0u8; MAX_NOISE_MESSAGE];
    for (index, message) in messages.iter().take(3).enumerate() {
        let (writer, reader) = if index % 2 == 0 { (&mut initiator, &mut responder) } else { (&mut responder, &mut initiator) };
        let length = writer.write_message(&unhex(&message["payload"]), &mut buffer).expect("write");
        assert_eq!(buffer[..length], unhex(&message["ciphertext"])[..], "{protocol} message {index}");
        reader.read_message(&buffer[..length], &mut out).expect("read");
    }
    if let Some(expected) = vector.get("handshake_hash") {
        assert_eq!(initiator.get_handshake_hash(), &unhex(expected)[..], "{protocol} handshake hash");
    }
    let mut initiator = initiator.into_transport_mode().expect("transport");
    let mut responder = responder.into_transport_mode().expect("transport");
    for (index, message) in messages.iter().enumerate().skip(3) {
        let (writer, reader) = if index % 2 == 0 { (&mut initiator, &mut responder) } else { (&mut responder, &mut initiator) };
        let length = writer.write_message(&unhex(&message["payload"]), &mut buffer).expect("write");
        assert_eq!(buffer[..length], unhex(&message["ciphertext"])[..], "{protocol} transport {index}");
        reader.read_message(&buffer[..length], &mut out).expect("read");
    }
}

fn published(path: &str, source: &str, names: &[&str]) -> Vec<Value> {
    let text = std::fs::read_to_string(path).expect("read published vector file");
    let file: Value = serde_json::from_str(&text).expect("parse published vector file");
    let mut picked = Vec::new();
    for vector in file["vectors"].as_array().expect("vectors") {
        let name = vector["protocol_name"].as_str().or(vector["name"].as_str()).unwrap_or("");
        if !names.contains(&name) {
            continue;
        }
        replay_published(vector);
        let get = |field: &str| vector.get(field).cloned();
        let psks = |field: &str| get(field).unwrap_or(json!([]));
        let mut entry = json!({
            "source": source,
            "protocolName": name,
            "initPrologue": get("init_prologue"),
            "initPsks": psks("init_psks"),
            "initStatic": get("init_static"),
            "initEphemeral": get("init_ephemeral"),
            "respPrologue": get("resp_prologue"),
            "respPsks": psks("resp_psks"),
            "respStatic": get("resp_static"),
            "respEphemeral": get("resp_ephemeral"),
            "messages": get("messages"),
        });
        if let Some(hash) = get("handshake_hash") {
            entry["handshakeHash"] = hash;
        }
        picked.push(entry);
    }
    assert!(!picked.is_empty(), "no matching vectors in {path}");
    picked
}

// ---------------------------------------------------------------------------------------------

struct RelayCase<'a> {
    id: &'a str,
    description: &'a str,
    client: &'a str,
    host: &'a str,
    payloads: [String; 3],
    client_versions: Vec<u32>,
    intro: Option<(&'a str, [u8; 32])>,
    /// The pinned key's epoch when `intro` is None, else the epoch the host's intro carries.
    host_key_epoch: u64,
}

fn relay_prologue(host_id: &str) -> Vec<u8> {
    let mut prologue = b"b4m-relay/1\x00".to_vec();
    prologue.extend_from_slice(host_id.as_bytes());
    prologue
}

fn party(name: &str) -> Party {
    Party { static_key: key(&format!("{name}/static")), ephemeral: key(&format!("{name}/ephemeral")) }
}

fn relay_vector(case: &RelayCase) -> Value {
    let client = party(case.client);
    let host = party(case.host);
    let prologue = relay_prologue(HOST_ID);
    let payloads = [case.payloads[0].as_bytes(), case.payloads[1].as_bytes(), case.payloads[2].as_bytes()];
    let mut run = run_handshake(XX, &prologue, &client, &host, None, &payloads);
    let mut to_host = Direction { sender: &mut run.initiator, receiver: &mut run.responder, sent: 0 };
    let request = br#"{"jsonrpc":"2.0","id":1,"method":"host/initialize"}"#;
    let request_records = to_host.send_envelope(request);
    let mut to_client = Direction { sender: &mut run.responder, receiver: &mut run.initiator, sent: 0 };
    let reply = br#"{"jsonrpc":"2.0","id":1,"result":{}}"#;
    let reply_records = to_client.send_envelope(reply);
    let mut entry = json!({
        "id": case.id,
        "description": case.description,
        "hostId": HOST_ID,
        "prologue": hx(&prologue),
        "clientStatic": hx(&client.static_key),
        "clientStaticPublic": hx(&public(&client.static_key)),
        "clientEphemeral": hx(&client.ephemeral),
        "hostStatic": hx(&host.static_key),
        "hostStaticPublic": hx(&public(&host.static_key)),
        "hostEphemeral": hx(&host.ephemeral),
        "clientVersions": case.client_versions,
        "hostKeyEpoch": case.host_key_epoch.to_string(),
        "hostVersions": [1],
        "messages": messages_json(&run.messages),
        "handshakeHash": hx(&run.handshake_hash),
        "transport": [
            { "direction": "clientToHost", "envelope": hx(request), "records": request_records.iter().map(|r| hx(r)).collect::<Vec<_>>() },
            { "direction": "hostToClient", "envelope": hx(reply), "records": reply_records.iter().map(|r| hx(r)).collect::<Vec<_>>() },
        ],
    });
    if let Some((intro_secret_id, intro_secret)) = &case.intro {
        entry["introSecretId"] = json!(intro_secret_id);
        entry["introSecret"] = json!(hx(intro_secret));
    }
    entry
}

fn b64url(bytes: &[u8]) -> String {
    const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let mut out = String::new();
    for chunk in bytes.chunks(3) {
        let b = [chunk[0], *chunk.get(1).unwrap_or(&0), *chunk.get(2).unwrap_or(&0)];
        let n = (u32::from(b[0]) << 16) | (u32::from(b[1]) << 8) | u32::from(b[2]);
        for i in 0..=chunk.len() {
            out.push(ALPHABET[((n >> (18 - 6 * i)) & 63) as usize] as char);
        }
    }
    out
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    assert!(args.len() == 4, "usage: generator <cacophony.txt> <noise-c-cacophony.txt> <noise-c-basic.txt>");

    // Published vectors.
    let mut noise = Vec::new();
    noise.extend(published(&args[1], "cacophony vectors/cacophony.txt", &[XX, XX_PSK3]));
    noise.extend(published(&args[2], "noise-c tests/vector/cacophony.txt", &[XX, XX_PSK3]));
    noise.extend(published(&args[3], "noise-c tests/vector/noise-c-basic.txt", &[XX, XX_PSK3]));

    // Relay handshakes.
    let host_public = public(&key("host/static"));
    let intro_secret = key("intro-secret");
    let intro_value = intro(&intro_secret, HOST_ID, &host_public, 1);
    let identity = r#"{"deviceId":"9b2f4c1e-3d5a-4b6c-8d7e-1f2a3b4c5d6e","deviceName":"Vector Phone"}"#.to_string();
    let relay_cases = [
        RelayCase {
            id: "relay-pinned",
            description: "Client has pinned the host key and sends no introSecretId.",
            client: "client",
            host: "host",
            payloads: [r#"{"v":[1]}"#.into(), r#"{"v":1,"hostName":"Vector Host"}"#.into(), identity.clone()],
            client_versions: vec![1],
            intro: None,
            host_key_epoch: 1,
        },
        RelayCase {
            id: "relay-introduced",
            description: "Client has not pinned the host: it asks for intro 'intro-1' and pins the key the intro vouches for.",
            client: "client",
            host: "host",
            payloads: [
                r#"{"v":[1],"introSecretId":"intro-1"}"#.into(),
                format!(r#"{{"v":1,"hostName":"Vector Host","introSecretId":"intro-1","intro":"{}","keyEpoch":"1"}}"#, b64url(&intro_value)),
                identity.clone(),
            ],
            client_versions: vec![1],
            intro: Some(("intro-1", intro_secret)),
            host_key_epoch: 1,
        },
        RelayCase {
            id: "relay-versions",
            description: "Client offers versions [1, 2]; the host speaks [1] and answers 1.",
            client: "client",
            host: "host",
            payloads: [r#"{"v":[1,2]}"#.into(), r#"{"v":1,"hostName":"Vector Host"}"#.into(), identity.clone()],
            client_versions: vec![1, 2],
            intro: None,
            host_key_epoch: 1,
        },
        RelayCase {
            id: "relay-rekey",
            description: "Fresh handshake whose transport the rekey vector runs on.",
            client: "rekey-client",
            host: "rekey-host",
            payloads: [r#"{"v":[1]}"#.into(), r#"{"v":1,"hostName":"Vector Host"}"#.into(), identity.clone()],
            client_versions: vec![1],
            intro: None,
            host_key_epoch: 1,
        },
    ];
    let relay: Vec<Value> = relay_cases.iter().map(relay_vector).collect();

    // Pairing handshake.
    let psk = key("pairing-psk");
    let phone = party("phone");
    let desktop = party("desktop");
    let mut pairing_run = run_handshake(XX_PSK3, b"b4m-pair/1", &phone, &desktop, Some(&psk), &[b"", b"", b""]);
    let pairing_request = br#"{"deviceId":"9b2f4c1e-3d5a-4b6c-8d7e-1f2a3b4c5d6e","name":"Vector Phone","platform":"ios"}"#;
    let pairing_records = Direction { sender: &mut pairing_run.initiator, receiver: &mut pairing_run.responder, sent: 0 }
        .send_envelope(pairing_request);
    let pairing = vec![json!({
        "id": "pairing",
        "description": "Phone (initiator) and Desktop (responder) with the pairing code's secret as psk.",
        "prologue": hx(b"b4m-pair/1"),
        "psk": hx(&psk),
        "initiatorStatic": hx(&phone.static_key),
        "initiatorStaticPublic": hx(&public(&phone.static_key)),
        "initiatorEphemeral": hx(&phone.ephemeral),
        "responderStatic": hx(&desktop.static_key),
        "responderStaticPublic": hx(&public(&desktop.static_key)),
        "responderEphemeral": hx(&desktop.ephemeral),
        "messages": messages_json(&pairing_run.messages),
        "handshakeHash": hx(&pairing_run.handshake_hash),
        "transport": [
            { "direction": "initiatorToResponder", "envelope": hx(pairing_request), "records": pairing_records.iter().map(|r| hx(r)).collect::<Vec<_>>() },
        ],
    })];

    // Records: chunking boundaries, both directions, on a fresh run of relay-pinned.
    let pinned = &relay_cases[0];
    let pinned_payloads = [pinned.payloads[0].as_bytes(), pinned.payloads[1].as_bytes(), pinned.payloads[2].as_bytes()];
    let mut records_run = run_handshake(XX, &relay_prologue(HOST_ID), &party("client"), &party("host"), None, &pinned_payloads);
    let client_lengths = [0, 1, 65_517, 65_518, 65_519, 131_036, 131_037, MAX_ENVELOPE];
    let host_lengths = [2, 70_000];
    let mut to_host = Direction { sender: &mut records_run.initiator, receiver: &mut records_run.responder, sent: 0 };
    let client_envelopes: Vec<Value> = client_lengths
        .iter()
        .enumerate()
        .map(|(index, &length)| envelope_json(length, index, &to_host.send_envelope(&envelope_bytes(length, index))))
        .collect();
    let mut to_client = Direction { sender: &mut records_run.responder, receiver: &mut records_run.initiator, sent: 0 };
    let host_envelopes: Vec<Value> = host_lengths
        .iter()
        .enumerate()
        .map(|(index, &length)| envelope_json(length, index, &to_client.send_envelope(&envelope_bytes(length, index))))
        .collect();
    let records = vec![
        json!({ "id": "records-client-to-host", "handshake": "relay-pinned", "direction": "clientToHost", "envelopes": client_envelopes }),
        json!({ "id": "records-host-to-client", "handshake": "relay-pinned", "direction": "hostToClient", "envelopes": host_envelopes }),
    ];

    // Rekey: 8-byte envelopes (envelope j is j as u64 big-endian), past two rekey boundaries.
    let rekey_count: u64 = 2 * RECORDS_PER_REKEY + 2;
    let rekey_case = &relay_cases[3];
    let rekey_payloads = [rekey_case.payloads[0].as_bytes(), rekey_case.payloads[1].as_bytes(), rekey_case.payloads[2].as_bytes()];
    let mut rekey_run = run_handshake(XX, &relay_prologue(HOST_ID), &party("rekey-client"), &party("rekey-host"), None, &rekey_payloads);
    let mut to_host = Direction { sender: &mut rekey_run.initiator, receiver: &mut rekey_run.responder, sent: 0 };
    let sample_at = [0u64, 1, 65_535, 65_536, 65_537, 131_071, 131_072, 131_073];
    let mut all = Vec::with_capacity(rekey_count as usize);
    let mut samples = Vec::new();
    for j in 0..rekey_count {
        let record = to_host.send_envelope(&j.to_be_bytes()).remove(0);
        if sample_at.contains(&j) {
            samples.push(json!({ "index": j, "ciphertext": hx(&record) }));
        }
        all.push(record);
    }
    let rekey = vec![json!({
        "id": "rekey-boundaries",
        "handshake": "relay-rekey",
        "direction": "clientToHost",
        "envelopeCount": rekey_count,
        "envelope": "u64 big-endian of the envelope index",
        "samples": samples,
        "recordsSha256": hx(&stream_hash(&all)),
    })];

    // Cipher-level vectors: nonce encoding, the last usable nonce, and REKEY.
    let cipher_key = key("cipher");
    let rekeyed = noise_rekey(&cipher_key);
    let cipher = vec![
        json!({ "id": "nonce-0", "key": hx(&cipher_key), "nonce": "0", "ad": hx(b"ad"), "plaintext": hx(b"hello"), "ciphertext": hx(&aead(&cipher_key, 0, b"ad", b"hello")) }),
        json!({ "id": "nonce-1", "key": hx(&cipher_key), "nonce": "1", "ad": "", "plaintext": hx(b"hello"), "ciphertext": hx(&aead(&cipher_key, 1, &[], b"hello")) }),
        json!({ "id": "nonce-2^32", "key": hx(&cipher_key), "nonce": "4294967296", "ad": "", "plaintext": hx(b"hello"), "ciphertext": hx(&aead(&cipher_key, 1 << 32, &[], b"hello")) }),
        json!({ "id": "last-nonce", "description": "2^64-2 is the last nonce a message may use; the next encrypt or decrypt fails with nonceExhausted.", "key": hx(&cipher_key), "nonce": (u64::MAX - 1).to_string(), "ad": "", "plaintext": hx(b"hello"), "ciphertext": hx(&aead(&cipher_key, u64::MAX - 1, &[], b"hello")), "thenError": "nonceExhausted" }),
        json!({ "id": "rekey", "description": "REKEY(k) = first 32 bytes of ENCRYPT(k, 2^64-1, empty, 32 zero bytes); the nonce is unchanged.", "key": hx(&cipher_key), "rekeyed": hx(&rekeyed), "nonce": "7", "ad": "", "plaintext": hx(b"hello"), "ciphertext": hx(&aead(&rekeyed, 7, &[], b"hello")) }),
    ];

    // Intros.
    let intro_vector = |id: &str, host_id: &str, key_epoch: u64| {
        json!({ "id": id, "introSecret": hx(&intro_secret), "hostId": host_id, "hostPublicKey": hx(&host_public), "keyEpoch": key_epoch.to_string(), "intro": hx(&intro(&intro_secret, host_id, &host_public, key_epoch)) })
    };
    let intros = vec![
        intro_vector("intro", HOST_ID, 1),
        intro_vector("intro-epoch-2", HOST_ID, 2),
        intro_vector("intro-max-epoch", HOST_ID, u64::MAX),
        intro_vector("intro-other-host", OTHER_HOST_ID, 1),
    ];

    // Sealed messages.
    let sealed_host = key("host/static");
    let recipient = key("phone/static");
    let recipient_public = public(&recipient);
    let sealed_plaintext = br#"{"v":1,"hostId":"3f1c2a9e-7b4d-4e8a-9c1f-5a6b7c8d9e0f","sessionId":"s-1","kind":"approval_needed","approvalId":"a-1","title":"Vector Host","detail":"Approve pnpm test?","at":1764806400000}"#;
    let sealed_value = seal(HOST_ID, &sealed_host, &recipient_public, &key("sealed/ephemeral"), sealed_plaintext);
    let sealed_empty = seal(HOST_ID, &sealed_host, &recipient_public, &key("sealed/ephemeral-2"), b"");
    let forged = seal(HOST_ID, &key("impostor/static"), &recipient_public, &key("sealed/ephemeral-3"), sealed_plaintext);
    let mut tampered = sealed_value.clone();
    *tampered.last_mut().unwrap() ^= 0x01;
    let mut low_order = vec![0u8; 32];
    low_order.extend_from_slice(&sealed_value[32..]);
    let sealed = vec![
        json!({ "id": "sealed", "hostId": HOST_ID, "hostStatic": hx(&sealed_host), "hostPublicKey": hx(&host_public), "recipientStatic": hx(&recipient), "recipientPublicKey": hx(&recipient_public), "ephemeral": hx(&key("sealed/ephemeral")), "plaintext": hx(sealed_plaintext), "sealed": hx(&sealed_value) }),
        json!({ "id": "sealed-empty", "hostId": HOST_ID, "hostStatic": hx(&sealed_host), "hostPublicKey": hx(&host_public), "recipientStatic": hx(&recipient), "recipientPublicKey": hx(&recipient_public), "ephemeral": hx(&key("sealed/ephemeral-2")), "plaintext": "", "sealed": hx(&sealed_empty) }),
    ];
    let sealed_failures = vec![
        json!({ "id": "sealed-tampered", "description": "Last tag byte flipped.", "hostId": HOST_ID, "hostPublicKey": hx(&host_public), "recipientStatic": hx(&recipient), "sealed": hx(&tampered), "error": "decryptFailed" }),
        json!({ "id": "sealed-forged", "description": "Sealed with another static key to the right recipient; the receiver checks against its pinned host key.", "hostId": HOST_ID, "hostPublicKey": hx(&host_public), "recipientStatic": hx(&recipient), "sealed": hx(&forged), "error": "decryptFailed" }),
        json!({ "id": "sealed-wrong-recipient", "description": "Opened with a different recipient key.", "hostId": HOST_ID, "hostPublicKey": hx(&host_public), "recipientStatic": hx(&key("client/static")), "sealed": hx(&sealed_value), "error": "decryptFailed" }),
        json!({ "id": "sealed-wrong-host-id", "description": "Opened under another hostId.", "hostId": OTHER_HOST_ID, "hostPublicKey": hx(&host_public), "recipientStatic": hx(&recipient), "sealed": hx(&sealed_value), "error": "decryptFailed" }),
        json!({ "id": "sealed-low-order-ephemeral", "description": "Ephemeral key replaced by the all-zero point (all-zero DH output).", "hostId": HOST_ID, "hostPublicKey": hx(&host_public), "recipientStatic": hx(&recipient), "sealed": hx(&low_order), "error": "decryptFailed" }),
        json!({ "id": "sealed-truncated", "description": "Shorter than ephemeral key plus tag.", "hostId": HOST_ID, "hostPublicKey": hx(&host_public), "recipientStatic": hx(&recipient), "sealed": hx(&sealed_value[..47]), "error": "decryptFailed" }),
    ];

    // Handshake failures. Message bytes come from relay-pinned / pairing above.
    let pinned_messages = &relay[0]["messages"];
    let mut tampered_message2 = unhex(&pinned_messages[1]["ciphertext"]);
    *tampered_message2.last_mut().unwrap() ^= 0x01;
    let mut low_order_message1 = vec![0u8; 32];
    low_order_message1.extend_from_slice(br#"{"v":[1]}"#);
    let impostor_public = hx(&public(&key("impostor/static")));
    let bad_intro = intro(&intro_secret, HOST_ID, &public(&key("impostor/static")), 1);
    let host_intro = |key_epoch: u64| json!({ "intro": hx(&intro(&intro_secret, HOST_ID, &host_public, key_epoch)), "keyEpoch": key_epoch.to_string() });
    let pinned_host = |public_key: &str, key_epoch: u64| json!({ "publicKey": public_key, "keyEpoch": key_epoch.to_string() });
    // Message 2 of relay-introduced with another payload: the host API refuses to write these.
    let introduced = &relay_cases[1];
    let introduced_message2 = |payload: String| -> String {
        let payloads = [introduced.payloads[0].as_bytes(), payload.as_bytes(), introduced.payloads[2].as_bytes()];
        let run = run_handshake(XX, &relay_prologue(HOST_ID), &party("client"), &party("host"), None, &payloads);
        hx(&run.messages[1].1)
    };
    let introduced_hello = |tail: &str| format!(r#"{{"v":1,"hostName":"Vector Host","introSecretId":"intro-1"{tail}}}"#);
    let intro_field = format!(r#","intro":"{}""#, b64url(&intro_value));
    let wire_failure = |id: &str, description: &str, tail: String| {
        json!({ "id": id, "handshake": "relay-introduced", "description": description, "side": "client", "replaceMessage": { "index": 1, "ciphertext": introduced_message2(introduced_hello(&tail)) }, "error": "handshakeFailed" })
    };
    let handshake_failures = vec![
        json!({ "id": "relay-tampered-message-2", "handshake": "relay-pinned", "description": "Client reads message 2 with its last byte flipped.", "side": "client", "replaceMessage": { "index": 1, "ciphertext": hx(&tampered_message2) }, "error": "decryptFailed" }),
        json!({ "id": "relay-wrong-host-id", "handshake": "relay-pinned", "description": "Host built for another hostId: prologues differ, so the client cannot read message 2.", "side": "client", "hostIdSeenByHost": OTHER_HOST_ID, "error": "decryptFailed" }),
        json!({ "id": "relay-low-order-ephemeral", "handshake": "relay-pinned", "description": "Message 1 carries the all-zero point as e; the host fails computing ee while writing message 2.", "side": "host", "replaceMessage": { "index": 0, "ciphertext": hx(&low_order_message1) }, "error": "invalidPublicKey" }),
        json!({ "id": "relay-version-mismatch", "handshake": "relay-pinned", "description": "Client offers only version 2.", "side": "host", "clientVersions": [2], "error": "versionMismatch", "closeCode": 4426 }),
        json!({ "id": "relay-host-unknown", "handshake": "relay-pinned", "description": "Client has no pin and no intro.", "side": "client", "pinnedHost": null, "error": "hostRefused" }),
        json!({ "id": "relay-host-key-changed", "handshake": "relay-pinned", "description": "Client pinned another key for this hostId and has no intro.", "side": "client", "pinnedHost": pinned_host(&impostor_public, 1), "error": "hostKeyChanged" }),
        json!({ "id": "relay-intro-for-other-key", "handshake": "relay-introduced", "description": "The host presents an intro made for another key.", "side": "client", "hostIntro": { "intro": hx(&bad_intro), "keyEpoch": "1" }, "error": "hostRefused" }),
        json!({ "id": "relay-intro-wrong-epoch", "handshake": "relay-introduced", "description": "The host presents the epoch-1 intro but claims keyEpoch 2.", "side": "client", "hostIntro": { "intro": hx(&intro_value), "keyEpoch": "2" }, "error": "hostRefused" }),
        json!({ "id": "relay-pin-matches-intro-ignored", "handshake": "relay-introduced", "description": "Client pinned the presented key at epoch 5: trust is pinned and the intro (epoch 1) is ignored.", "side": "client", "pinnedHost": pinned_host(&hx(&host_public), 5), "expectTrust": "pinned", "expectHostKeyEpoch": "5" }),
        json!({ "id": "relay-intro-newer-epoch-replaces-pin", "handshake": "relay-introduced", "description": "Client pinned another key at epoch 1; a valid intro at epoch 2 vouches for the presented one.", "side": "client", "pinnedHost": pinned_host(&impostor_public, 1), "hostIntro": host_intro(2), "expectTrust": "replacedPin", "expectHostKeyEpoch": "2" }),
        json!({ "id": "relay-intro-same-epoch-other-key", "handshake": "relay-introduced", "description": "Client pinned another key at epoch 2; a valid intro at the same epoch cannot replace it.", "side": "client", "pinnedHost": pinned_host(&impostor_public, 2), "hostIntro": host_intro(2), "error": "hostKeyChanged" }),
        json!({ "id": "relay-intro-older-epoch", "handshake": "relay-introduced", "description": "Client pinned another key at epoch 3; a valid intro at epoch 2 cannot replace it.", "side": "client", "pinnedHost": pinned_host(&impostor_public, 3), "hostIntro": host_intro(2), "error": "hostKeyChanged" }),
        json!({ "id": "relay-pin-at-max-epoch", "handshake": "relay-introduced", "description": "Client pinned another key at epoch 2^64-1; no intro can carry a higher epoch, so the pin cannot be replaced.", "side": "client", "pinnedHost": pinned_host(&impostor_public, u64::MAX), "hostIntro": host_intro(u64::MAX), "error": "hostKeyChanged" }),
        json!({ "id": "relay-intro-max-epoch", "handshake": "relay-introduced", "description": "Client has no pin; a valid intro at epoch 2^64-1 introduces the key.", "side": "client", "pinnedHost": null, "hostIntro": host_intro(u64::MAX), "expectTrust": "introduced", "expectHostKeyEpoch": u64::MAX.to_string() }),
        wire_failure("relay-key-epoch-overflow", "Message 2 carries keyEpoch 2^64, one past the largest epoch.", format!(r#"{intro_field},"keyEpoch":"18446744073709551616""#)),
        wire_failure("relay-key-epoch-zero", "Message 2 carries keyEpoch 0; epochs start at 1.", format!(r#"{intro_field},"keyEpoch":"0""#)),
        wire_failure("relay-key-epoch-leading-zero", "Message 2 carries keyEpoch \"01\", not a canonical decimal.", format!(r#"{intro_field},"keyEpoch":"01""#)),
        wire_failure("relay-key-epoch-number", "Message 2 carries keyEpoch as a JSON number, not a string.", format!(r#"{intro_field},"keyEpoch":1"#)),
        wire_failure("relay-intro-without-key-epoch", "Message 2 carries an intro and no keyEpoch.", intro_field.clone()),
        wire_failure("relay-key-epoch-without-intro", "Message 2 carries a keyEpoch and no intro.", r#","keyEpoch":"1""#.to_string()),
        json!({ "id": "relay-device-not-paired", "handshake": "relay-pinned", "description": "Host has no key stored for the deviceId.", "side": "host", "pairedPublicKey": null, "error": "deviceRefused", "closeCode": 4403 }),
        json!({ "id": "relay-device-key-mismatch", "handshake": "relay-pinned", "description": "Host stored another key for the deviceId.", "side": "host", "pairedPublicKey": hx(&public(&key("impostor/static"))), "error": "deviceRefused", "closeCode": 4403 }),
        json!({ "id": "pairing-wrong-psk", "handshake": "pairing", "description": "Responder holds another pairing secret: message 3 fails.", "side": "responder", "responderPsk": hx(&key("other-psk")), "error": "decryptFailed" }),
        json!({ "id": "pairing-wrong-responder-key", "handshake": "pairing", "description": "The pairing code named another responder key.", "side": "initiator", "expectedResponderKey": hx(&public(&key("impostor/static"))), "error": "hostRefused" }),
    ];

    // Record failures on a fresh run of relay-pinned, client to host. `craft` plaintexts are
    // encrypted in order from nonce 0 by the sender's raw cipher.
    let mut fail_run = run_handshake(XX, &relay_prologue(HOST_ID), &party("client"), &party("host"), None, &pinned_payloads);
    let mut crafted = Direction { sender: &mut fail_run.initiator, receiver: &mut fail_run.responder, sent: 0 };
    let first = crafted.encrypt_record(b"\x01{}");
    let second = crafted.encrypt_record(b"\x01[]");
    let mut fail_run = run_handshake(XX, &relay_prologue(HOST_ID), &party("client"), &party("host"), None, &pinned_payloads);
    let mut crafted = Direction { sender: &mut fail_run.initiator, receiver: &mut fail_run.responder, sent: 0 };
    let unknown_header = crafted.encrypt_record(b"\x02x");
    let mut fail_run = run_handshake(XX, &relay_prologue(HOST_ID), &party("client"), &party("host"), None, &pinned_payloads);
    let mut crafted = Direction { sender: &mut fail_run.initiator, receiver: &mut fail_run.responder, sent: 0 };
    let short_more = crafted.encrypt_record(b"\x00x");
    let mut tampered_second = second.clone();
    *tampered_second.last_mut().unwrap() ^= 0x01;
    let record_failures = vec![
        json!({ "id": "record-tampered", "description": "Second record's last tag byte flipped.", "deliver": [hx(&first), hx(&tampered_second)], "failsAt": 1, "error": "decryptFailed" }),
        json!({ "id": "record-replayed", "description": "The first record delivered twice.", "deliver": [hx(&first), hx(&first)], "failsAt": 1, "error": "decryptFailed" }),
        json!({ "id": "record-reordered", "description": "Second record delivered first.", "deliver": [hx(&second), hx(&first)], "failsAt": 0, "error": "decryptFailed" }),
        json!({ "id": "record-unknown-header", "description": "Header byte 0x02.", "deliver": [hx(&unknown_header)], "failsAt": 0, "error": "malformedRecord" }),
        json!({ "id": "record-short-continuation", "description": "A 0x00 (more follows) record with one data byte instead of 65,518.", "deliver": [hx(&short_more)], "failsAt": 0, "error": "malformedRecord" }),
        json!({ "id": "record-oversize", "description": "65,536 bytes, one over the Noise message limit: refused before decryption.", "deliverZeroBytesOfLength": 65_536, "failsAt": 0, "error": "malformedRecord" }),
        json!({ "id": "record-undersize", "description": "16 bytes: a tag with no header byte, refused before decryption.", "deliverZeroBytesOfLength": 16, "failsAt": 0, "error": "malformedRecord" }),
        json!({ "id": "record-empty-final-after-full", "description": "A full 0x00 record (pattern 0 data) then an empty 0x01 record: a second encoding of a 65,518-byte envelope, refused.", "craftFullContinuationRecords": 1, "craftFinalData": "", "failsAt": 1, "error": "malformedRecord" }),
        json!({ "id": "record-envelope-too-large", "description": "257 full 0x00 records (data per the envelope pattern, index 0) crafted with the raw send cipher: the 257th takes the envelope past 16 MiB.", "craftFullContinuationRecords": 257, "failsAt": 256, "error": "envelopeTooLarge" }),
    ];

    let output = json!({
        "format": "b4m-secure-channel-vectors/1",
        "description": "Test vectors for the Bike4Mind remote secure channel. Format: apps/desktop/protocol/README.md.",
        "generator": {
            "path": "apps/desktop/protocol/vector-generator",
            "noise": "snow 0.10.3",
            "cipherIntroSealed": "RustCrypto aes-gcm 0.10, hkdf 0.12, hmac 0.12, sha2 0.10, x25519-dalek 2",
            "keys": "every private key, psk and secret is SHA-256(\"b4m-secure-channel-vectors/1/\" || label)",
        },
        "constants": {
            "maxNoiseMessageBytes": MAX_NOISE_MESSAGE,
            "maxRecordDataBytes": MAX_RECORD_DATA,
            "recordsPerRekey": RECORDS_PER_REKEY,
            "maxEnvelopeBytes": MAX_ENVELOPE,
            "closeCodes": { "deviceRefused": 4403, "versionMismatch": 4426 },
        },
        "noise": noise,
        "relayHandshakes": relay,
        "pairingHandshakes": pairing,
        "records": records,
        "rekey": rekey,
        "cipher": cipher,
        "intros": intros,
        "sealed": sealed,
        "failures": {
            "handshake": handshake_failures,
            "record": record_failures,
            "sealed": sealed_failures,
        },
    });
    println!("{}", serde_json::to_string_pretty(&output).expect("serialize"));
}
