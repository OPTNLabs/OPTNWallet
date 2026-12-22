# P2P CashFusion Protocol — Comprehensive Reference

**Status:** **Implemented.** Protocol v4, 6 / 4 / 10 gather knobs, ACK-shrink,
Auto, and Tor fail-closed are in this tree. Chipnet 10-way has been dogfooded.
This document describes **how OPTN Wallet’s peer-to-peer CashFusion works in
this repository**. It is the authoritative contributor and audit-oriented
reference for the P2P path: wire format, phases, wallet outer loop, Auto
behaviour, and safety gates.

**Companion docs**

| Doc                                                                        | Role                                                                       |
| -------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| [p2p-cashfusion-privacy-layers.md](./p2p-cashfusion-privacy-layers.md)     | Naming map: Tor vs NIP-59 vs Pedersen vs blind Schnorr vs **output onion** |
| [THREAT_MODEL.md](./THREAT_MODEL.md)                                       | Adversaries and what each can/cannot do                                    |
| [cashfusion-implementation-scope.md](./cashfusion-implementation-scope.md) | Ship status — **both** P2P and classic server paths **done**               |
| [p2p-cashfusion-knobs.md](./p2p-cashfusion-knobs.md)                       | Internal protocol floors/caps/timings — **not** wallet settings            |
| [p2p-cashfusion-faq.md](./p2p-cashfusion-faq.md)                           | Short answers (missing signature, blame, onion, shrink, 0-conf)            |
| Source under `crates/optn-fusion/src/p2p/` and `src/platform/desktop/nostr/` | Normative behaviour (Rust runs the rounds; TypeScript is its parity peer)   |

**Design goal (non-negotiable, and met in code):** P2P is a **different
transport**, not a weaker protocol. Cryptography that server CashFusion uses
(Pedersen commitments, blind Schnorr credentials, Tor, **output-onion**
unlinkability of outputs) carries over. There is **no dedicated fusion server**
and **no extra infrastructure** beyond public Nostr relays, Tor, and the
Bitcoin Cash network (Chipnet for development dogfood).

> **Naming:** “Onion” in this doc means the **peer peel chain**
> (`onionCrypto.ts`), **not** Tor. See
> [privacy layers](./p2p-cashfusion-privacy-layers.md).

---

## 1. Code map (where truth lives)

| Concern                                                            | Primary files                                                                       |
| ------------------------------------------------------------------ | ----------------------------------------------------------------------------------- |
| Pool discovery, live filter, group selection                       | `src/platform/desktop/nostr/fusion.ts`                                              |
| Coordinator election                                               | `fusion.ts` → `electCoordinator`                                                    |
| Rendezvous (proposal / ACK / shrink / start)                       | `fusionRendezvous.ts`                                                               |
| Round choreography (credentials → onion → assemble → sign → final) | `fusionSession.ts`                                                                  |
| Canonical tx assembly & pre-sign safety                            | `fusionRound.ts`, `fusionSign.ts`                                                   |
| NIP-59 gift-wrap transport                                         | `fusionTransport.ts`                                                                |
| Output onion (peer peel + shuffle)                                 | `onionCrypto.ts`                                                                    |
| Blind Schnorr issuer + requester (TS)                              | `fusionBlindSchnorr.ts`                                                             |
| Pedersen commits (TS)                                              | `fusionPedersen.ts`                                                                 |
| Protocol knobs (min/safe/max, tiers, gather/onion budgets)         | `fusionKnobs.ts` — [knobs.md](./p2p-cashfusion-knobs.md), **not** wallet UI          |
| Phase budgets / server parity timing                               | `fusionTiming.ts`                                                                   |
| Auto policy (cooldown, rendezvous tick)                            | `crates/optn-app/src/fusion.rs`                                                     |
| Per-coin fuse depth (rounds-per-coin)                              | `crates/optn-core/src/fusion/depth.rs`; renderer copy in `fusionCoinDepth.ts`       |
| Coin choice; holding coins for a round                             | `crates/optn-core/src/fusion/coin_selection.rs`; `crates/optn-runtime/src/coin_holds.rs` |
| Outer loop (manual + Auto; same path)                              | `crates/optn-fusion-native/src/driver.rs`; the desktop starts it from `FusionRunnerService.ts` |
| Wallet / Tor / gather / completion                                 | `crates/optn-fusion-native/src/p2p_round.rs`                                        |
| Auto start in the renderer                                         | `useAutoFusion.ts`                                                                  |
| UI (P2P panel, Auto controls)                                      | `P2pFusionTransportPreview.tsx`, `AutoFusionControls.tsx`, `CashFusionSettings.tsx` |
| The same protocol in Rust (pure state machines, no I/O)           | `crates/optn-fusion/src/p2p/` — interop vectors both ways: `test-vectors/p2p-fusion.json` (TS → Rust), `test-vectors/p2p-fusion-rust.json` (Rust → TS) |
| Rust host over Nostr and Tor (desktop, CLI, docker lab)            | `crates/optn-fusion-native/src/p2p_round.rs` — `optn fusion --p2p`, `OPTN_FUSION_MODE=p2p` in `packages/docker-dev` |

Protocol message version: **`ROUND_MSG_VERSION = 4`** (`fusionRound.ts`).
Version 4 is incompatible with v3/v2 and rejects other versions.

**v4 credential binding (Electron Cash F2):** blind-sign
`sha256(serialized EC Component)` with a per-component `salt_commitment`
(see `fusionComponentV4.ts`, `docs/p2p-ec-component-plane-v4.md`). Inputs
carry `saltCommitments[]` next to credentials; outputs carry
`saltCommitment` inside the onion payload. Serial remains a separate
nullifier. Unlinkability stays on throwaway Nostr + Tor, not on stripping
commitments.

---

## 2. High-level picture

```text
┌─────────────┐     public Nostr      ┌─────────────┐
│  Peer A     │◄── kind 12230 pool ──►│  Peer B     │
│ (ephemeral  │     announcements     │ (ephemeral  │
│  identity)  │   (+ local BC stress) │  identity)  │
└──────┬──────┘                       └──────┬──────┘
       │  NIP-59 gift-wrap (kind 1059)       │
       │  to ephemeral round pubkeys         │
       └──────────────┬──────────────────────┘
                      │
              elected coordinator
              = blind-Schnorr issuer
                      │
         credentials → onion outputs
         → assemble → sign own inputs
         → broadcast (any peer may)
                      │
                      ▼
                 BCH network
```

**Roles**

1. **Peer** — a wallet instance that joined the pool with a fresh secp256k1
   identity for this attempt only (not the long-term chat/wallet Nostr key).
2. **Coordinator** — one peer, elected deterministically from the participant
   set. Responsibilities:
   - Publish blind-issuer parameters (`credential_params`), re-sending until
     peers request credentials (Tor gift-wrap drops are common)
   - Answer blind challenges (`credential_response`) after Pedersen checks
   - Collect credentialed inputs and onion-revealed outputs
   - Assemble the CoinJoin template and distribute it
   - Collect input signatures and produce the final tx
   - Attempt broadcast (others also broadcast for liveness)
3. **Issuer** — the **same process** as the coordinator for that round. There is
   no separate credential server. The issuer holds a one-shot nonce pool;
   reusing a nonce would leak the round private key.

The coordinator **never receives other peers’ private keys**. Every peer
independently verifies the assembled template (`verifyFusionSafety` + BCH VM)
before signing **only its own inputs**.

Server-based CashFusion and P2P share the **wallet outer loop** (manual/Auto
start, live UTXO refresh, fuse depth, cooldown, coin holds) in
`crates/optn-fusion-native/src/driver.rs`. They do **not** share the on-wire
protocol.

---

## 3. Identities and transport

### 3.1 Ephemeral round identity

- Generated per fusion **attempt** (`generateRoundIdentity` / `generateSecretKey`).
- Pool announcements and round gift-wraps are signed / addressed under this key.
- Chat (NIP-06 wallet identity) uses a **different** pubkey; subscriptions do
  not overlap.
- Abandoned keys are **retired** so a later gather cannot treat your own
  previous Start as a peer (ghost overcount).

### 3.2 Pool announcement (public, replaceable)

| Constant                   | Value                      | Meaning                                   |
| -------------------------- | -------------------------- | ----------------------------------------- |
| `POOL_ANNOUNCE_KIND`       | **12230**                  | NIP-01 **replaceable** kind (10000–19999) |
| `FUSION_POOL_PROTOCOL`     | **1**                      | Content protocol number                   |
| `POOL_PEER_TTL_SECONDS`    | **180**                    | Announcement expiry window                |
| `POOL_REANNOUNCE_SECONDS`  | ~refresh interval          | Live peers re-sign `created_at`           |
| `POOL_LIVE_ACTIVE_SECONDS` | **24**                     | Soft “last heard” window                  |
| Tag `t`                    | `optn-fusion-v1-{network}` | Network-scoped pool                       |

**Why replaceable 12230:** Ephemeral kinds are not stored/replayed. Late Tor
joiners would never see earlier announces. Replaceable + `since` + re-announce
keeps a rolling pool.

Announcement content (JSON) includes: `protocol`, `network`, `epoch`, `tiers[]`,
`numInputs`, `expiresAt`. Withdrawal publishes an already-expired announcement.

**Same-origin multi-window stress:** a `BroadcastChannel` may mirror pool events
locally. Production discovery remains Nostr over Tor.

### 3.3 Soft vs strict live peers

Gather maintains two views (`p2p_round.rs`, `collectRolling` in `fusion.ts`):

| View       | Rule                                                  | Use                               |
| ---------- | ----------------------------------------------------- | --------------------------------- |
| **Soft**   | Live filter without lock-strict `created_at`          | Approximate count / “expect more” |
| **Strict** | Must re-publish during **this** gather (`lockStrict`) | Lock / propose set                |

Ghosts (own retired keys, blamed session keys, stale announces) are dropped.
Status logs look like: `strict=3 soft=4 peak=3/4` (counts only — no pubkeys).

### 3.4 Round messages (private, gift-wrap)

| Constant   | Value                                                |
| ---------- | ---------------------------------------------------- |
| Wire kind  | **1059** (NIP-59 gift-wrap — same outer kind as DMs) |
| Addressing | `#p` = recipient’s **ephemeral round** pubkey        |

Layers: outer 1059 (random author + scrambled time) → seal → rumor JSON
(`RoundMessage`). On the wire, fusion traffic looks like ordinary private DMs;
disambiguation is by **who** is addressed, not a custom kind.

Every message carries **message binding**: `version`, random `nonce` (hex),
`timestamp` (reject if age &gt; 300s or skew &gt; 30s). Nonces are tracked per
peer to resist replay within a session.

---

## 4. Gathering and group selection

### 4.1 Group size

Live values: `getFusionKnobs()` in `fusionKnobs.ts`. Contributor table:
[p2p-cashfusion-knobs.md](./p2p-cashfusion-knobs.md). These are **protocol**
constants, not CashFusion wallet settings.

| Constant                    | Value  | Meaning                                                          |
| --------------------------- | ------ | ---------------------------------------------------------------- |
| `minPlayers`                | **6**  | Lock gather / first proposal                                     |
| `minSafePlayers`            | **4**  | ACK-shrink / coordinator failover floor (onion still needs ≥3)   |
| `maxPlayers`                | **10** | Cap per round                                                    |
| Onion floor                 | **3**  | Mix-net needs ≥2 peelers                                         |
| `CREDENTIAL_SLOTS_PER_PEER` | **24** | Per peer per round: at most 6 outputs and 18 inputs              |

Gather **locks at 6**. If two peers miss ACK (or the coordinator vanishes
before start), the remainder may **re-propose** the exact ACKed set if it is
still ≥4. Mid-onion / mid-sign cannot rewrite the tx. Mixed windows with
different caps (e.g. 8 vs 10) cannot agree — restart every window after a
knob change.

### 4.2 Gather budgets (`fusionKnobs.ts` / `fusionTiming.ts`)

| Constant                    | Value                  | Role                                           |
| --------------------------- | ---------------------- | ---------------------------------------------- |
| `P2P_GATHER_MAX_MS`         | **120s** (`JOIN_WAIT`) | Max discover when peers seen                   |
| `P2P_GATHER_ALONE_MS`       | **35s**                | Manual alone abort                             |
| `P2P_GATHER_ALONE_AUTO_MS`  | **120s**               | Auto alone wait for peers                      |
| `P2P_GATHER_MIN_MS`         | **10s**                | Min gather before locking a legal set (6…9)    |
| `P2P_GATHER_FAST_WARMUP_MS` | **5s**                 | Warm-up when already at MAX                    |
| `P2P_SMALL_SET_HOLD_MS`     | **20s**                | Extra hold after last new peer below max       |
| `P2P_PEER_SET_STABLE_MS`    | **4s**                 | Membership must be stable before lock          |
| `P2P_PEAK_GRACE_MS`         | **15s**                | Grace after peak drops before accepting shrink |

**Lock policy (summary):**

- `n < 6`: never lock; wait or fail alone budget.
- `6 ≤ n < 10`: after min gather + stable + hold after last new peer.
- `n ≥ 10`: fast lock after short warm-up + short stable.
- After propose only: shrink to the exact ACKed remainder if `n ≥ 4`.

### 4.3 Compatible tier selection

`selectFusionGroup(announcements, min, max)`:

1. Prefer the tier with the **largest** compatible set.
2. On a tie, prefer the **larger** tier amount.
3. Cap by `maxParticipants` and a component budget
   (`numInputs + MAX_OUTPUTS_PER_PEER` per peer ≤ `MAX_TOTAL_COMPONENTS`).

### 4.4 Election (set-bound)

```text
commitment = sort(unique pubkeys).join('|')
ticket(candidate) = hash of `${commitment}#${candidate}`
winner = argmin(ticket), tie-break on pubkey string
```

Implemented in `electCoordinator`. Bound to the **full set**, so a peer cannot
pick a key offline that always wins without knowing who else will join.

### 4.5 Rendezvous messages (ACK + shrink)

| Type             | Who                  | Purpose                                                        |
| ---------------- | -------------------- | -------------------------------------------------------------- |
| `round_proposal` | Would-be coordinator | Offers `session`, `network`, `tier`, `epoch`, `participants[]` |
| `round_ack`      | Every proposed peer  | Accepts that proposal                                          |
| `round_shrink`   | Coordinator          | Names the ACKed remainder that goes on after a missing ACK     |
| `round_start`    | Coordinator          | Locks the set; everyone proceeds to `runFusionRound`           |
| `abort`          | Anyone               | Ends the attempt with a reason                                 |

First proposal waits for every listed peer. If some never ACK (or the
coordinator vanishes) before start, the remainder may **re-propose the exact
ACKed set** when it is still ≥ `minSafePlayers` (4). A set below 4 is
refused. Mid-onion / mid-sign cannot rewrite the participant list. Timeouts:

| Constant                   | Value                      |
| -------------------------- | -------------------------- |
| `P2P_RENDEZVOUS_MS`        | **60s**                    |
| `P2P_PROPOSAL_TIMEOUT_MS`  | **20s**                    |
| `P2P_RENDEZVOUS_RESEND_MS` | **1.2s** re-offer / re-ACK |

---

## 5. Round phases (protocol v4) — exact order

Source of truth: `runFusionRound` → `runCoordinator` / `runParticipant` in
`fusionSession.ts`.

### Phase budgets (active round body)

| Constant                           | Value         | Role                                              |
| ---------------------------------- | ------------- | ------------------------------------------------- |
| `P2P_ROUND_TIMEOUT_MS`             | **80s**       | Overall active-round ceiling (server blame close) |
| `P2P_CREDENTIAL_WAIT_MS`           | **35s**       | Wait for `credential_params` / response over Tor  |
| `P2P_CREDENTIAL_PARAMS_RESEND_MS`  | **1.5s**      | Coordinator re-sends params to lagging peers      |
| `P2P_CREDENTIAL_PARAMS_RESEND_MAX` | **12**        | Cap resends                                       |
| `P2P_MISSING_OUTPUTS_ONION_MS`     | **36s**       | Per peel hop (`missingOutputsOnionMs`)            |
| `P2P_COMPONENT_JITTER_MS`          | **30–250 ms** | Per-component send jitter                         |
| Onion declare / output resends     | bounded       | Tor drop recovery without open-ended spam         |
| `P2P_SIG_RESEND_MS`                | **1.5s**      | Signature re-send, one per message, never over a pass still going out |

### Phase A — Credential parameters (coordinator = issuer)

1. Coordinator creates an issuer with `participants × 24` one-shot nonces
   (`totalCredentialSlots`).
2. Self-issues credentials for **its own** inputs (same crypto path).
3. Self-checks Pedersen balance for its contribution.
4. Sends every other peer `credential_params` (`roundPubkey`,
   `blindNoncePoints[]`), and **re-sends** to peers that have not yet
   requested credentials (Tor gift-wrap often drops the first delivery).

Slot layout: peers sorted lexicographically by pubkey; peer at sorted index
`i` owns slots `[i*24, i*24 + 24)`.

### Phase B — Credential request (every non-coordinator peer)

Each peer:

1. Builds **Pedersen** commitments for every input and output component
   (signed amounts: input `+value − fee`, output `−(value + fee)`), using
   Electron Cash size/fee formulas shared with `fusionRound.ts`.
2. For each **input**, builds a `BlindSignatureRequest` over the Electron Cash
   component with its salt commitment, protobuf-encoded:

```text
msg = SHA256( serialized EC Component { salt_commitment, input } )
```

(`inputComponentBlindMessage` in `fusionComponentV4.ts`, `p2p_component.rs`).
Outputs are bound the same way in Phase D.

3. Sends `credential_request` with blinded challenges + Pedersen fields.

### Phase C — Issuer response

Coordinator, for each `credential_request`:

1. Rejects duplicate requests from the same peer.
2. Verifies Pedersen:  
   `Σ amount_commitments == excess_fee · H + total_nonce · G`  
   with CashFusion H = compressed  
   `0x02 || "CashFusion gives us fungibility."`
3. Ensures each `index` lies in **that peer’s** reserved slot range.
4. For each request, `s = k_index + e·x`, then **destroys** `k_index`
   (second use → hard error — classic Schnorr nonce-reuse leak).
5. Replies `credential_response`.

Peer unblinds to a 64-byte BCH Schnorr signature and verifies it under
`roundPubkey` over the input message hash before continuing.

### Phase D — Component submission

**Inputs** (with credential sigs, jittered):

Each `inputs` message is published under a **throwaway key** on a one-shot
Tor circuit — same isolation as outputs — and carries **one** input. The
coordinator does not take `from` as identity. Admission is the blind
credential (`acceptInputs`).
Assembly cannot proceed until every accepted input is credentialed.

**Outputs (onion only — no direct/2-party path)**

Every output is onion-wrapped through  
`mixOrder = sort(participants \ {coordinator})`  
(coordinator **assembles**, does **not** peel). Each hop peels one ECDH+AES-GCM
layer, **CSPRNG** Fisher–Yates shuffles the batch, and forwards. Last peeler
reveals plaintext outputs only to the coordinator. Rounds require ≥3 peers so
there are always ≥2 peelers.

Supporting messages: `onion_declare` (output counts), `onion_output` (blobs),
`components_ready`.

Before wrapping, each output is encoded with a fresh 32-byte serial and a
64-byte blind Schnorr credential. The credential message commits to the
network, session, tier, component role (`output`), canonical script/value, and
serial. Every layer carries the same fixed 384-byte plaintext block, so the
credential does not introduce output-size fingerprints. The final peeler stays
anonymous: it reveals authorizable outputs, not its round identity.

The coordinator issues exactly the declared input/output credential quota only
after the peer's Pedersen balance proof succeeds. Before assembly it verifies
every output credential, requires the exact aggregate output count, and
atomically records the serial nullifiers. Replays remain rejected across an
active-round retry or reload; nullifiers clear only when that round succeeds or
conclusively aborts. Failure is **loud** — no silent fallback to plaintext.

**Transport isolation per anonymous component.** Sealing a component under a
fresh throwaway key defeats the *coordinator*, not the *relay*: if every
component of a round leaves over one shared socket, the relay groups them by
connection and the fresh keys buy nothing against that observer. Each
anonymous component (`inputs`, `outputs`, `onion_output`, `signature`)
therefore publishes on its own short-lived pool, closed immediately after
(`createComponentPool`, `nostr/fusionTransport.ts`). The Tor WebSocket
implementation is installed globally, so one pool means one connection and
one circuit with its own SOCKS isolation token — the same property Electron
Cash obtains from a separate covert connection per component. Subscriptions
keep the persistent pools; only publishing is one-shot.

Control plane stays named: ACK, `credential_request` (quota + Pedersen),
ready, abort. That is **how many**, not **which UTXO**. Signatures go out like
inputs: one per message, each under its own throwaway key and circuit and after
its own delay, first send and re-send alike. A message signing several inputs,
or a burst of them, would re-group anonymous inputs whatever key sealed it.
What is left is timing: a peer's messages still fall within one short window,
which overlaps with the other peers' windows. A generic abort does **not** restore an accused key via
control-plane disclosures. A dead round stays unnamed.

### Phase E — Assemble, verify, sign

1. Coordinator flattens all inputs + output pool → `assembleFusionTx`
   (BIP69-style sort; rejects duplicate outpoints / bad fees).
2. Sends `assembled` with full input/output lists to every peer.
3. Every peer runs `verifyFusionSafety` (own outputs present, fee bounds, etc.)
   then `signMyInputs` (SIGHASH_ALL|FORKID = `0x41`) **only for own keys**.
4. Peers return their signatures one per message; coordinator checks each
   outpoint against the template, merges sigs, runs full BCH VM verification before broadcast.

If any assembled input is never signed, the coordinator keeps re-sending
`assembled` and then the round **times out and aborts**. No tx is broadcast.
The set cannot shrink here — a missing signer does not produce a smaller
CoinJoin. See [FAQ](./p2p-cashfusion-faq.md).

### Phase F — Final and broadcast liveness

1. Coordinator broadcasts, then sends `final { txid, txHex }`.
2. Each peer verifies `final` against the template it signed.
3. Peers **also** broadcast after a random 2–8 s jitter so a dead coordinator
   connection cannot strand a fully signed CoinJoin.

Post-broadcast: the driver waits until the network shows the transaction, then
**records fuse depth** for Auto stopping.

---

## 6. Message catalogue (v4; incompatible with v3/v2)

All messages include binding fields: `version`, `nonce`, `timestamp`, and
usually `session`.

| `type`                | Direction                            | Required fields (beyond binding)                                                                    |
| --------------------- | ------------------------------------ | --------------------------------------------------------------------------------------------------- |
| `round_proposal`      | → peers                              | `network`, `tier`, `epoch`, `participants`                                                          |
| `round_ack`           | → coordinator                        | `network`, `tier`, `epoch`                                                                          |
| `round_shrink`        | coordinator → ACKed peers            | `network`, `tier`, `epoch`, `remaining` (the ACKed set that goes on)                                |
| `round_start`         | → peers                              | `network`, `tier`, `epoch`, `participants`                                                          |
| `credential_params`   | coordinator → peers                  | `roundPubkey`, `blindNoncePoints[]`                                                                 |
| `credential_request`  | peer → coordinator                   | `inputCount`, `outputCount`, `requests[]`, `amountCommitments[]`, `pedersenTotalNonce`, `excessFee` |
| `credential_response` | coordinator → peer                   | `responses[]`                                                                                       |
| `inputs`              | peer → coordinator                   | `inputs[]`, `credentialSigs[]`, `saltCommitments[]` (parallel, required; one input per message)     |
| `outputs`             | anonymous final peeler → coordinator | `outputs[]`, each with canonical output, serial, and blind credential                               |
| `onion_declare`       | peer → peelers                       | `outputCount`                                                                                       |
| `onion_output`        | peer → next peeler                   | `onion` (base64), `mixOrder[]`                                                                      |
| `components_ready`    | peer → coordinator                   | (session only)                                                                                      |
| `assembled`           | coordinator → peers                  | `inputs[]`, `outputs[]`                                                                             |
| `signature`           | peer → coordinator                   | `sigs[]` (`prevTxid`, `prevIndex`, `unlockingBytecode`); sent with one signature per message        |
| `final`               | coordinator → peers                  | `txid`, `txHex`                                                                                     |
| `abort`               | any                                  | `reason` (≤240 chars)                                                                               |
| `blame`               | any (verifiable)                     | `accused`, `code`, `evidence` — **prove-or-don't-blame** (hard crypto only)                          |
| `component_disclosure`| legacy parse only                    | **Not sent.** Old peers may still emit it; it is dropped and never used as evidence.                |

Parsing is strict (`parseRoundMessage`): size caps, hex shapes, participant
sets, money bounds. Invalid messages surface as protocol errors.

Protocol v4 is fail-closed: v2 and v3 messages are rejected rather than
downgraded. This wire-version change does not alter the deliberate chain
transaction profile:
P2P transactions remain version 2 and do not add the classic `FUZ` OP_RETURN.

---

## 7. Cryptography (exact)

### 7.1 BCH Schnorr (non-blind)

- Signature: 64 bytes = `R.x (32) || s (32)`.
- Challenge: `e = SHA256(R.x || compressed(P) || msg32) mod n`.
- Verify: reconstruct `R = s·G − e·P`, require `jacobi(R.y) = +1` and matching
  `R.x`.

### 7.2 Blind Schnorr (CashFusion / Electron Cash scheme)

Issuer holds `x`, publishes `P = x·G`, and for each slot `R = k·G`.

Requester:

```text
a,b ← random
R' = ±(R + a·G + b·P)   // sign chosen so jacobi(R'.y)=+1
e' = SHA256(R'.x || compressed(P) || m)
e  = ±e' + b            // sent to issuer (blinded)
```

Issuer: `s = k + e·x` (then discard `k`).

Requester unblinds: `s' = ±(s + a)`; signature is `R'.x || s'`.

Issuer never sees `(R'.x, s')`, so it cannot link the request to the final
credential by value. **Nonce reuse across two different `e` values leaks `x`.**
Implementation enforces one-shot slots in both TS and Rust.

### 7.3 Pedersen

```text
H = decompress( 0x02 || "CashFusion gives us fungibility." )
C = amount·H + nonce·G   // amount is signed (i64 as scalar)
```

Wire form: **65-byte uncompressed** point. Balance check uses the additive
homomorphism so the issuer/coordinator never needs individual amounts to verify
the peer’s declared excess fee.

### 7.4 What credentials do _not_ do

- They do **not** hide the assembled template from the **coordinator** (same
  class as a fusion server: every input outpoint and every output, not a
  labeled who→coin map).
- **Output onion** (not Tor) is what prevents _peers and intermediate peel hops_
  from linking which participant contributed which **output**.
- **Anonymous transport** (`inputs` / `signature` under throwaway + one-shot
  Tor) is what prevents the coordinator from taking `from` as input identity.
- Input ownership for spending is still ordinary BCH signatures at sign time;
  credentials authorize inclusion in **this round’s** CoinJoin under the round
  issuer key.

---

## 8. Wallet outer loop (shared by manual + Auto)

Both **Start P2P** and **Auto** run the shared Rust driver
(`crates/optn-fusion-native/src/driver.rs`); the desktop starts it with
`startFusionRound`. There is one spending path so cooldowns, depth, and coin
holds cannot diverge.

### 8.1 Pre-round coin selection

1. Electrum UTXO refresh.
2. Drop CashToken and frozen UTXOs (`select_fusion_coins`).
3. **Auto only:** keep coins with fuse depth **&lt; rounds-per-coin**.
   Manual Start may re-fuse at any depth.
4. Offer and hold at most 20 coins, largest first. The round itself takes the
   **18** largest (`MAX_INPUT_CREDENTIALS_PER_PEER`); the rest wait for a later
   round.

Unconfirmed (0-conf) coins **are** eligible (documented BCH divergence from
Electron Cash’s hard exclude).

### 8.2 Fuse depth (rounds-per-coin)

| Concept       | Behaviour                                                                                                    |
| ------------- | ------------------------------------------------------------------------------------------------------------ |
| Setting       | UI **Rounds per coin** (`fuseDepth`, default **3**, clamped 1–10)                                            |
| Meaning       | Auto stops once **each coin** has been through that many completed fuses                                     |
| Inheritance   | New outputs get `min(input depths) + 1` (Electron Cash–style MIN ancestry)                                   |
| Storage       | Per-outpoint map + **per-CoinJoin txid** depth (resists key remap); memory + localStorage + BroadcastChannel |
| Change number | Clears Auto depth-met idle and **restarts** evaluation toward the new target                                 |
| New funds     | Send/receive/change → depth 0 coins → Auto may run again                                                     |

After a verified broadcast, `FusionDepthBook::record_round` removes the spent
coins and records the created ones.

### 8.3 Auto cooldowns (`crates/optn-app/src/fusion.rs`)

| Outcome                               | Wait                                                                                             |
| ------------------------------------- | ------------------------------------------------------------------------------------------------ |
| Successful paid fuse                  | **20s**                                                                                          |
| Fail / cancel / empty pool / no peers | **10s**                                                                                          |
| All coins at depth (or no BCH coins)  | **30 min** idle (wake on UTXO activity with below-depth coins, or raise rounds-per-coin)         |

Never multi-minute fee cooldowns for ordinary fail/success.

### 8.4 One run at a time

- The Rust side refuses a second run while one is going, whichever window asks,
  so two windows cannot both pay fees.
- The coins of a round are held in the runtime (`hold_for_fusion`), so a send
  cannot take them.

### 8.5 Auto engine (`useAutoFusion`)

- Mounted app-wide (not only on the CashFusion screen).
- **UTXO refresh** (send/receive/any tx) wakes Auto; if coins are below depth,
  clears long depth-met idle and starts without waiting for the tick slot.
- Poll/rendezvous open window clusters independent clients for gather entry;
  activity-driven ticks skip that wait.
- Changing **Rounds per coin** clears cooldown and re-ticks Auto.

### 8.6 Blame (P2P-specific)

Not the server path's `blame.rs`. The server can accuse by connection identity. P2P cannot:
happy-path components have no `from`.

Shipped policy — abort does **not** open a disclosure window.
There is no `runBlamePhase` and no `BLAME_WINDOW_MS`. Generic abort never
requests or emits `component_disclosure`. A late disclosure from an old
peer is dropped. `findFaultInDisclosures` is unwired (tests only).

Live path:

1. A **received** message fails a hard crypto/structural check.
2. Coordinator (or any peer) may `blameAndFail` with evidence.
3. Every peer runs `verifyBlameReport` before honoring a remote `blame`.
   Unverifiable reports are ignored (anti-frame).
4. A missing signature, timeout, late join, or missing ACK is an
   **ambiguous abort**. Nobody is named. `invalid_signature_set` is
   rejected as evidence.

**Prove-or-don't-blame** codes: `pedersen_unbalanced`,
`credential_slot_oob`, `invalid_component_commitment`,
`invalid_input_credential`, `duplicate_outpoint`. Accused = ephemeral
round key; local 10-minute ghost only (`recordBlamedSessionKey`). See
[FAQ](./p2p-cashfusion-faq.md) and
[proposed-blame](./proposed-blame-p2p-cashfusion.md).

---

## 9. Comparison: server CashFusion vs P2P

| Property                | Server path (`crates/optn-fusion/src`) | P2P path (`p2p/`, `nostr/*`)                |
| ----------------------- | -------------------------------------- | ------------------------------------------- |
| Discovery               | TCP fusion server / pool tags          | Nostr replaceable announcements             |
| Transport               | Protobuf frames over TCP(+TLS)+Tor     | NIP-59 gift-wrap over Nostr (+Tor)          |
| Issuer                  | Dedicated fusion server                | Elected peer coordinator                    |
| Pedersen                | Full component model + blame           | Per-peer commit at credential time          |
| Blind Schnorr           | Server signs; client requester in Rust | Coordinator `BlindIssuer`; TS requester     |
| Covert / output privacy | Separate Tor circuits per component    | **One-shot socket per anonymous component** + jitter + **output onion** |
| Blame                   | Full EC-style component blame          | Crypto faults only; no abort disclosure     |
| Assembly trust          | Server proposes; client checks         | Coordinator proposes; **every** peer checks |
| Broadcast               | Client/server paths                    | Coordinator + peer liveness broadcast       |
| Outer wallet loop       | Same driver (`driver.rs`)              | Same                                        |
| Network                 | Chipnet for tests; never mainnet in CI | Same rule                                   |

---

## 10. Safety gates (must not be weakened)

1. **Zero-touch upstream:** P2P lives under `src/platform/desktop/**` (and
   related desktop wiring). Do not “fix” by editing upstream mobile sources
   for convenience.
2. **Chipnet only in automated tests** — no mainnet fusion fixtures.
3. **Never log mnemonics / private keys / seed material.**
4. **Locked wallet is actually locked** — do not suppress auto-lock while a
   round runs.
5. **CashToken coins are not fused.**
6. **Output onion on failure fails the round** — no silent plaintext downgrade.
7. **Issuer nonce one-shot** — never “retry sign” on the same slot.
8. **Agreed set only** — fuse exactly the set every member ACKed. It may shrink
   to the ACKed remainder before start (≥ 4), never after.
9. **MIN ≥ 3** — onion privacy floor; no 2-party CoinJoin path.
10. **Tor fail-closed for P2P** — no clearnet Nostr for fusion.
11. **Depth claims use MIN ancestry** — never overstate privacy.
12. **Manual Start may re-fuse; Auto respects rounds-per-coin.**

---

## 11. Testing the mechanism

| Suite                                        | What it proves                                          |
| -------------------------------------------- | ------------------------------------------------------- |
| `nostr/__tests__/fusionBlindSchnorr.test.ts` | Blind round-trip, nonce reuse refusal, Pedersen balance |
| `nostr/__tests__/fusionSession.test.ts`      | Multi-peer in-memory CoinJoin + onion + credentials     |
| `nostr/__tests__/fusionRendezvous.test.ts`   | Election / proposal / shrink behaviour                  |
| `nostr/__tests__/fusionSign.test.ts`         | Wire byte-order / signing invariants                    |
| `nostr/__tests__/fusion.test.ts`             | Pool live filter, soft vs strict ghosts                 |
| `__tests__/fusionCoinDepth.test.ts`          | Depth inheritance, stop at target, txid fallback        |
| `__tests__/FusionRunnerService.test.ts`      | Starting and stopping the Rust driver, reported results |
| `cargo test -p optn-core fusion`             | Coin choice, depth, blind Schnorr, Pedersen             |
| `cargo test -p optn-fusion p2p`              | Rust round: TS vectors, whole simulated rounds, faults  |
| `nostr/__tests__/p2pRustInterop.test.ts`     | TS peers accept what a Rust peer sends                  |
| `cargo test -p optn-fusion-native --test p2p_local_relay` | Ten Rust hosts fuse through a real relay   |
| Chipnet live multi-window                    | On-chain CoinJoin (manual; not assumed green in CI)     |

In-memory multi-peer success proves the **state machine and crypto wiring**.
It does **not** replace a chipnet confirmation of relays + Tor + Electrum.

---

## 12. Glossary

| Term                             | Meaning here                                                                                         |
| -------------------------------- | ---------------------------------------------------------------------------------------------------- |
| **Credential**                   | Unblinded BCH Schnorr signature under the **round** issuer key over an input’s domain-separated hash |
| **Issuer**                       | Holder of `x` and one-shot `k_i`; the elected coordinator                                            |
| **Coordinator**                  | Peer that issues credentials and assembles the tx template                                           |
| **Component**                    | One input or output in a fusion round                                                                |
| **Tier**                         | Target fused coin denomination (sats) peers advertise                                                |
| **Mix order**                    | Ordered list of peelers for **output onion**; excludes coordinator                                   |
| **Output onion**                 | ECDH+AES-GCM peel/shuffle among peers — **not Tor**                                                  |
| **Tor transport**                | SOCKS path for Nostr sockets — network IP privacy                                                    |
| **NIP-59 gift-wrap**             | Relay-facing encryption of round messages                                                            |
| **Session**                      | Round id string bound into every message for that attempt                                            |
| **Rounds-per-coin / fuse depth** | Auto stop condition: how many completed fuses per coin                                               |
| **Strict / soft peers**          | Lock set vs approximate live set during gather                                                       |
| **ACK-shrink**                   | After propose, continue with the ACKed remainder if still ≥4; never mid-onion                        |

Privacy layer roles (Tor / gift-wrap / Pedersen / blind Schnorr / output onion):
[p2p-cashfusion-privacy-layers.md](./p2p-cashfusion-privacy-layers.md).

---

## 13. Change control

When you change the wire format, crypto, gather policy, or Auto depth/cooldown:

1. Bump `ROUND_MSG_VERSION` if old clients must not parse new messages.
2. Update **this document**, [p2p-cashfusion-knobs.md](./p2p-cashfusion-knobs.md)
   if floors/caps/timings changed, and, if naming/layers change,
   [privacy-layers](./p2p-cashfusion-privacy-layers.md) in the same PR.
3. Add or extend sabotage-style tests (break the invariant → that test fails).
4. Keep Electron Cash / 00-Wallet references honest: cite files, do not invent
   behaviour without reading their tree.

---

_Last updated: protocol v4, 6/4/10 knobs, ACK-shrink, anonymous
`inputs`/`signature`/`outputs` (throwaway + one-shot Tor), control plane
still named — **implemented**, not planned._
