# Secure channel test vectors

`secure-channel-vectors.json` is the cross-platform contract for the remote secure channel: the
TypeScript implementation (`apps/desktop/src/shared/secureChannel`) and the Swift and Kotlin
clients all run every vector in it. A platform passes when it reproduces every byte and every
expected failure below.

Nothing in the file comes from the code under test. It is produced by `vector-generator/`, which
uses [snow](https://github.com/mcginty/snow) 0.10.3 for every Noise handshake and transport
message (rekeys included) and the RustCrypto crates (`aes-gcm`, `hkdf`, `hmac`, `sha2`,
`x25519-dalek`) for the cipher, intro and sealed-message vectors. It also copies in the published
vectors for this suite after replaying each one through snow.

## The channel in brief

- Cipher suite: 25519, AESGCM (AES-256-GCM, 16-byte tag), SHA256. The Noise AESGCM nonce is 32
  zero bits followed by the 64-bit counter **big-endian**. Every primitive used is available in
  both Node's and Electron's `crypto` (an earlier draft used ChaChaPoly, which Electron's lacks).
- Handshake: `Noise_XX_25519_AESGCM_SHA256`, client initiator, host responder, prologue
  `"b4m-relay/1" || 0x00 || hostId` (hostId: lowercase canonical UUID, ASCII). Payloads are UTF-8
  JSON: message 1 (cleartext, hashed) `{v:[versions], introSecretId?}`; message 2
  `{v, hostName, introSecretId?, intro?, keyEpoch?}` (`intro` base64url, no padding); message 3
  `{deviceId, deviceName}`. Unknown fields are ignored.
- Payload limits (a violation is `handshakeFailed`): `hostName` and `deviceName` at most 256
  characters; `introSecretId` and `deviceId` 1..128 characters; every version an integer in
  `1..65535`; message 1 offers 1..16 versions; `intro` exactly 43 base64url characters with the 2
  trailing padding bits zero.
- `keyEpoch` is the host key's epoch: an unsigned 64-bit counter, 1 for a host's first key and
  one more for each new key, so `1..2^64-1`. On the wire it is a JSON string holding the canonical
  decimal (no sign, no leading zeros: `"1"` to `"18446744073709551615"`). Message 2 carries
  `keyEpoch` exactly when it carries `intro`; one without the other, a non-canonical or
  non-string `keyEpoch`, `"0"`, or a value above 2^64-1 makes message 2 invalid
  (`handshakeFailed`).
- Message 1 carries `introSecretId` (in cleartext) whenever the caller passes one, and only then.
  When a client passes it is the client's policy, set by the remote-access design, not by this
  module.
- Intro (v2): `intro = HMAC-SHA256(introSecret, "b4m-intro/2" || hostId || hostPublicKey ||
  keyEpoch)`, `keyEpoch` as 8 bytes big-endian. Computing one for an epoch outside `1..2^64-1` is
  a caller error; verifying one never succeeds.
- Trust: the client pins a host key together with its epoch, and decides before it sends
  message 3:
  - pinned key equals the presented key: `pinned` (any intro is ignored; the epoch stays the
    pinned one);
  - pinned key differs: `replacedPin` only with a valid intro (for the `introSecretId` it asked
    for) whose `keyEpoch` is strictly greater than the pinned epoch, else `hostKeyChanged` (no
    intro, invalid intro, equal or lower epoch; a pin at 2^64-1 can never be replaced);
  - no pin: `introduced` with a valid intro at any epoch, else `hostRefused`.

  The client then pins the presented key with the epoch it reports (the pinned one for
  `pinned`, the intro's otherwise). The host accepts the client key only if it equals the key
  stored for `deviceId`. Key comparisons are constant-time.

- Pairing: `Noise_XXpsk3_25519_AESGCM_SHA256`, prologue `"b4m-pair/1"`, the pairing secret as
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

The TypeScript implementation also runs this suite inside the installed Electron binary
(`pnpm --filter @bike4mind/desktop test:electron-crypto`, `--repo` adds the full rekey run), since
Electron's `crypto` is BoringSSL-backed and lacks some ciphers Node's has.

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

| Section              | What to check                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `constants`          | Equal to the implementation's constants.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `noise`              | Published vectors, cacophony format. Run the handshake with fixed ephemerals; every message's ciphertext matches, then the transport messages match; they continue the handshake's alternation, so the first transport message (index 3) is the responder's. `handshakeHash` when present.                                                                                                                                                                                                                                                                                                                    |
| `relayHandshakes`    | Run client and host with the given keys and fixed ephemerals; the three messages match byte for byte (payload bytes are this exact JSON encoding), both sides' handshake hashes match, then each `transport` envelope encrypts to exactly `records` and decrypts back. Client trust is `introduced` when `introSecret` is present (the client has no pin; the host sends the intro for `hostStaticPublic` at `hostKeyEpoch`), else `pinned` (the client pinned `hostStaticPublic` at `hostKeyEpoch`); either way the client reports `hostKeyEpoch`. The host is given `clientStaticPublic` as the paired key. |
| `pairingHandshakes`  | Same, for XXpsk3.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `records`            | Redo the named handshake, then send each envelope (pattern `patternIndex`, `length` bytes) in order in `direction`: record count, each record's length, the stream hash and (when listed) the records themselves match; the receiver returns nothing until the last record, then the envelope.                                                                                                                                                                                                                                                                                                                |
| `rekey`              | Redo the named handshake; send `envelopeCount` envelopes client to host, envelope `j` being `j` as u64 big-endian (one record each). Sampled records match and so does the stream hash over all of them.                                                                                                                                                                                                                                                                                                                                                                                                      |
| `cipher`             | A bare cipher with `key` at `nonce`: `ciphertext` matches. `rekey`: after `REKEY()` the key is `rekeyed`, and encrypting at `nonce` (unchanged by rekey) gives `ciphertext`. `last-nonce`: the message at nonce 2^64-2 succeeds, the next encrypt and the next decrypt fail with `nonceExhausted`.                                                                                                                                                                                                                                                                                                            |
| `intros`             | `computeIntro` at `keyEpoch` (decimal) matches; flipping one bit, or verifying at a neighbouring epoch, fails verification.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `sealed`             | Sealing with the fixed `ephemeral` gives `sealed`; opening it gives `plaintext`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `failures.handshake` | Run the named handshake with the change the entry describes (`replaceMessage`, `hostIdSeenByHost`, `clientVersions`, `pinnedHost` (`{publicKey, keyEpoch}`, or null for no pin), `hostIntro` (`{intro, keyEpoch}` the host sends), `pairedPublicKey`, `responderPsk`, `expectedResponderKey`); the step on `side` fails with `error`, or succeeds with `expectTrust` and `expectHostKeyEpoch`.                                                                                                                                                                                                                |
| `failures.record`    | Redo `relay-pinned` and feed the host's receiver: the records in `deliver`, or `deliverZeroBytesOfLength` zero bytes, or `craftFullContinuationRecords` full `0x00` records (pattern 0 data) followed, when `craftFinalData` is present, by one `0x01` record with that data, all encrypted with the client's raw send cipher. The record at `failsAt` fails with `error` and the channel is closed.                                                                                                                                                                                                          |
| `failures.sealed`    | Opening fails with `error`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |

### Sealed message

```
key = HKDF-SHA256(salt = empty,
                  ikm  = DH(ephemeral, recipient) || DH(hostStatic, recipient),
                  info = "b4m-sealed/1" || hostId || ephemeralPublic || hostPublic || recipientPublic,
                  length = 32)
out = ephemeralPublic || AES-256-GCM(key, nonce = 12 zero bytes, ad = empty, plaintext)
```

The receiver uses its pinned host key, never one from the message. Every rejection, an all-zero DH
included, is `decryptFailed`.

## Published vectors used

| Source                                                   | Commit                                     | File SHA-256                                                       |
| -------------------------------------------------------- | ------------------------------------------ | ------------------------------------------------------------------ |
| `haskell-cryptography/cacophony` `vectors/cacophony.txt` | `8ee9d41e34a1a596cfa3ab12aa4069ff87dc1247` | `3bde7c09a6f349ee11c825c50fcc02649f8f02a47c857a459206b357f9386cae` |
| `rweather/noise-c` `tests/vector/cacophony.txt`          | `cfe25410979a87391bb9ac8d4d4bef64e9f268c6` | `e1b0c4100b6c6e76378705a4954c3293f3752a55b586a3a252cecbfc937538c9` |
| `rweather/noise-c` `tests/vector/noise-c-basic.txt`      | `cfe25410979a87391bb9ac8d4d4bef64e9f268c6` | `e826749cf90efda26be85410381f4b1f75552c61c7c0dcad7f9ffb4d639e4e45` |

Only the `Noise_XX_25519_AESGCM_SHA256` and `Noise_XXpsk3_25519_AESGCM_SHA256` entries are
copied: both from cacophony's file, and `Noise_XX_25519_AESGCM_SHA256` from each noise-c file
(neither noise-c file has an `XXpsk3` AESGCM entry).

## Regenerating

The file is generated once and changes only with a new channel version. To reproduce it:

```bash
cargo build --release --manifest-path apps/desktop/protocol/vector-generator/Cargo.toml
./apps/desktop/protocol/vector-generator/target/release/b4m-secure-channel-vectors \
  cacophony.txt noise-c-cacophony.txt noise-c-basic.txt > apps/desktop/protocol/secure-channel-vectors.json
```

with the three published files above as arguments. The output must be byte-identical to the
checked-in file.
