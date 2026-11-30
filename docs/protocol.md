# BlueEar protocol v1

The desktop media role uses the Windows A2DP connection API. This protocol carries companion pairing, microphone control and the microphone stream. A phone selects one transport at a time. Each role has its own desktop process and active device.

## Transport and framing

- **Bluetooth** uses a bonded, authenticated and encrypted RFCOMM socket. Windows advertises service UUID `84a54ca3-1951-42ec-9d24-9b7e7c6d5369`. The companion connects to the PC that the user selected.
- **LAN** uses WebSocket binary messages over TLS, at `wss://<local-ip>:39231/blueear`. The companion verifies the SHA-256 DER certificate fingerprint obtained from the pairing QR code. The desktop restricts connections to the chosen interface's IPv4 subnet.
- **Wi-Fi Direct (experimental)** uses the LAN transport over a temporary WPA2 network created by Windows in Wi-Fi Direct legacy access-point mode. The companion requests the network from Android after scanning the QR code and uses the returned network for its BlueEar connection.
- Each frame is an unsigned byte kind, a big-endian unsigned 32-bit body length, and the body. RFCOMM is a byte stream. WSS uses one complete frame per WebSocket message. Control frames use kind 1 and a UTF-8 JSON body of up to 16 KiB. Audio frames use kind 2 and the layout below.

## Pairing and identity

The QR code is JSON with `type: "blueear-pair"`, `v: 1`, `pcId`, `name`, `transport`, and `token`. For LAN it also contains `url` and `fingerprint`. Wi-Fi Direct uses `transport: "lan"` and adds a `wifi` object with `ssid` and `passphrase`. A QR code expires after two minutes and can complete one pairing. The pairing token is a random 32-byte value encoded as unpadded Base64URL. Keep pairing codes private because they contain credentials. A new Wi-Fi Direct group may need a fresh QR code, since its network credentials and address can change.

1. The phone sends `hello` with `peerId`, `name`, `clientNonce`, and `authType` set to `pair` or `resume`.
2. The PC replies with `challenge` containing `pcId`, `serverNonce`, and its `proof`. The phone verifies the PC identity and sends `auth` with its own `proof`.
3. The PC verifies the response and sends `ready` with `pcId`. For new bindings both endpoints derive the same peer secret. With an existing binding the peer secret is used to resume without the QR code.

Nonces are random 32-byte values encoded as unpadded Base64URL. The proof is HMAC-SHA256 using the raw pairing token or the stored peer secret and the UTF-8 transcript `blueear-v1|role|pcId|peerId|clientNonce|serverNonce`. IDs use lowercase hyphenated UUIDs. The roles are `server` and `client`. After pairing, the same MAC with role `secret` yields the 32-byte peer secret. Proofs are transmitted as unpadded Base64URL. The pairing token and peer secret themselves are kept off the wire.

## Microphone session

The JSON envelope is `{v, type, requestId?, payload}`. Payloads are objects. The desktop sends `mic.request` with a fresh `sessionId`. The phone sends `mic.accept` after user approval and successful acquisition, or `mic.decline` with a reason. `mic.mute` includes `muted` and `mic.stop` ends the session. Both carry the same `sessionId` and can originate from either endpoint. Idle links stay open with `ping` and `pong`.

Each audio body contains the 16-byte session UUID in network order, a big-endian unsigned 32-bit stream ID, a big-endian unsigned 32-bit sequence number and a big-endian unsigned 64-bit sample index, followed by one raw Opus packet. The microphone is stream 1, mono, 48 kHz, 20 ms per packet. Sequence numbers start at zero and the sample index is the sequence number × 960. Duplicate, stale or unrelated session audio is discarded. The single encoding and common stream metadata form the boundary for later media tracks and routing.
