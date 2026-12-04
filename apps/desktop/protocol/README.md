# Secure channel test vectors

`secure-channel-vectors.json` is the cross-platform contract for the remote secure channel: the
TypeScript implementation (`apps/desktop/src/shared/secureChannel`) and the Swift and Kotlin
clients all run every vector in it. A platform passes when it reproduces every byte and every
expected failure below.

Nothing in the file comes from the code under test. It is produced by `vector-generator/`, which
uses [snow](https://github.com/mcginty/snow) 0.10.3 for every Noise handshake and transport
message (rekeys included) and the RustCrypto crates (`chacha20poly1305`, `hkdf`, `hmac`, `sha2`,
`x25519-dalek`) for the cipher, intro and sealed-message vectors. It also copies in the published
vectors for this suite after replaying each one through snow.

## The channel in brief

- Handshake: `Noise_XX_25519_ChaChaPoly_SHA256`, client initiator, host responder, prologue
  `"b4m-relay/1" || 0x00 || hostId` (hostId: lowercase canonical UUID, ASCII). Payloads are UTF-8
  JSON: message 1 (cleartext, hashed) `{v:[versions], introSecretId?}`; message 2
  `{v, hostName, introSecretId?, intro?}` (`intro` base64url, no padding); message 3
  `{deviceId, deviceName}`. Unknown fields are ignored.
- `introSecretId` (cleartext in message 1) is sent while the client has not yet pinned this host,
  or on exactly one retry after a `hostKeyChanged` failure, so a reinstalled host can present an
  intro for its new key. The channel module sends it whenever its caller passes one; the client
  callers (Desktop, iOS, Android) enforce the rule.
- Trust: the client accepts the host key if it equals the pinned key, or if
  `intro == HMAC-SHA256(introSecret, "b4m-intro/1" || hostId || hostPublicKey)` for the intro it
  asked for. The host accepts the client key only if it equals the key stored for `deviceId`.
  Both comparisons are constant-time.
- Pairing: `Noise_XXpsk3_25519_ChaChaPoly_SHA256`, prologue `"b4m-pair/1"`, the pairing secret as
  psk, empty payloads; the initiator also checks the responder key equals the one the code named.
- Records: an envelope is split into records of `1 header byte || data`; header `0x00` = more
  follows, `0x01` = last. Every record but the last carries exactly 65,518 data bytes, and a
  last record is empty only when it is the envelope's only record (an empty envelope), so each
  envelope has one encoding. A receiver refuses any other encoding. Each record is one Noise transport message with empty
  associated data. Envelopes are at most 16 MiB (16,777,216 bytes).
- Rekey: before encrypting or decrypting the record at position `n` of a direction (counting from
  0 after the handshake), if `n > 0` and `n % 65536 == 0`, call Noise `REKEY()` on that direction's
  cipher. The nonce is not reset.
- Any failure on receive closes the channel; there is no resynchronisation.
- Sealed message: see `sealed` below.
- Ephemeral keys are always fresh random keys. Reproducing a vector needs the vector's fixed
  ephemeral key; in the TypeScript implementation only the test-only `secureChannel/testing.ts`
  (`withFixedEphemeral`) can supply one, and a guard test keeps it out of production code. Other
  platforms should likewise keep that hook out of their public API.
- All-zero X25519 outputs are refused everywhere.

## Conventions

- Byte strings are lowercase hex. Nonces are decimal strings (they exceed 2^53).
- Outside the `noise` section (which keeps the published files' own keys), every private key,
  psk and secret is `SHA-256("b4m-secure-channel-vectors/1/" || label)`.
- "Envelope pattern `j`" of length `L` is bytes `(i + 7 * j) mod 251` for `i` in `0..L`.
- A stream hash (`recordsSha256`) is SHA-256 over, for each record in order,
  `u32 big-endian length || record`.
- Expected errors use these codes; a platform maps them to its own error type:
  `decryptFailed`, `invalidPublicKey`, `handshakeFailed`, `versionMismatch`, `deviceRefused`,
  `hostRefused`, `hostKeyChanged`, `malformedRecord`, `envelopeTooLarge`, `nonceExhausted`.

## Sections

| Section              | What to check                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `constants`          | Equal to the implementation's constants.                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `noise`              | Published vectors, cacophony format. Run the handshake with fixed ephemerals; every message's ciphertext matches, then the transport messages match; they continue the handshake's alternation, so the first transport message (index 3) is the responder's. `handshakeHash` when present.                                                                                                                                                                                 |
| `relayHandshakes`    | Run client and host with the given keys and fixed ephemerals; the three messages match byte for byte (payload bytes are this exact JSON encoding), both sides' handshake hashes match, then each `transport` envelope encrypts to exactly `records` and decrypts back. Client trust is `introduced` when `introSecret` is present (the client has no pin), else `pinned` (the client pinned `hostStaticPublic`). The host is given `clientStaticPublic` as the paired key. |
| `pairingHandshakes`  | Same, for XXpsk3.                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `records`            | Redo the named handshake, then send each envelope (pattern `patternIndex`, `length` bytes) in order in `direction`: record count, each record's length, the stream hash and (when listed) the records themselves match; the receiver returns nothing until the last record, then the envelope.                                                                                                                                                                             |
| `rekey`              | Redo the named handshake; send `envelopeCount` envelopes client to host, envelope `j` being `j` as u64 big-endian (one record each). Sampled records match and so does the stream hash over all of them.                                                                                                                                                                                                                                                                   |
| `cipher`             | A bare cipher with `key` at `nonce`: `ciphertext` matches. `rekey`: after `REKEY()` the key is `rekeyed`, and encrypting at `nonce` (unchanged by rekey) gives `ciphertext`. `last-nonce`: the message at nonce 2^64-2 succeeds, the next encrypt and the next decrypt fail with `nonceExhausted`.                                                                                                                                                                         |
| `intros`             | `computeIntro` matches; flipping one bit fails verification.                                                                                                                                                                                                                                                                                                                                                                                                               |
| `sealed`             | Sealing with the fixed `ephemeral` gives `sealed`; opening it gives `plaintext`.                                                                                                                                                                                                                                                                                                                                                                                           |
| `failures.handshake` | Run the named handshake with the change the entry describes (`replaceMessage`, `hostIdSeenByHost`, `clientVersions`, `pinnedHostKey`, `hostIntro`, `pairedPublicKey`, `responderPsk`, `expectedResponderKey`); the step on `side` fails with `error`, or succeeds with `expectTrust`.                                                                                                                                                                                      |
| `failures.record`    | Redo `relay-pinned` and feed the host's receiver: the records in `deliver`, or `deliverZeroBytesOfLength` zero bytes, or `craftFullContinuationRecords` full `0x00` records (pattern 0 data) followed, when `craftFinalData` is present, by one `0x01` record with that data, all encrypted with the client's raw send cipher. The record at `failsAt` fails with `error` and the channel is closed.                                                                       |
| `failures.sealed`    | Opening fails with `error`.                                                                                                                                                                                                                                                                                                                                                                                                                                                |

### Sealed message

```
key = HKDF-SHA256(salt = empty,
                  ikm  = DH(ephemeral, recipient) || DH(hostStatic, recipient),
                  info = "b4m-sealed/1" || hostId || ephemeralPublic || hostPublic || recipientPublic,
                  length = 32)
out = ephemeralPublic || ChaCha20-Poly1305(key, nonce = 12 zero bytes, ad = empty, plaintext)
```

The receiver uses its pinned host key, never one from the message. Every rejection, an all-zero DH
included, is `decryptFailed`.

## Published vectors used

| Source                                                   | Commit                                     | File SHA-256                                                       |
| -------------------------------------------------------- | ------------------------------------------ | ------------------------------------------------------------------ |
| `haskell-cryptography/cacophony` `vectors/cacophony.txt` | `8ee9d41e34a1a596cfa3ab12aa4069ff87dc1247` | `3bde7c09a6f349ee11c825c50fcc02649f8f02a47c857a459206b357f9386cae` |
| `rweather/noise-c` `tests/vector/cacophony.txt`          | `cfe25410979a87391bb9ac8d4d4bef64e9f268c6` | `e1b0c4100b6c6e76378705a4954c3293f3752a55b586a3a252cecbfc937538c9` |
| `rweather/noise-c` `tests/vector/noise-c-basic.txt`      | `cfe25410979a87391bb9ac8d4d4bef64e9f268c6` | `e826749cf90efda26be85410381f4b1f75552c61c7c0dcad7f9ffb4d639e4e45` |

Only the `Noise_XX_25519_ChaChaPoly_SHA256` and `Noise_XXpsk3_25519_ChaChaPoly_SHA256` entries
are copied.

## Regenerating

The file is generated once and changes only with a new channel version. To reproduce it:

```bash
cargo build --release --manifest-path apps/desktop/protocol/vector-generator/Cargo.toml
./apps/desktop/protocol/vector-generator/target/release/b4m-secure-channel-vectors \
  cacophony.txt noise-c-cacophony.txt noise-c-basic.txt > apps/desktop/protocol/secure-channel-vectors.json
```

with the three published files above as arguments. The output must be byte-identical to the
checked-in file.
