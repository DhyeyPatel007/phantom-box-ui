# PHANTOM-BOX Local Bridge & Demo Device

Dependency-free local bridge (`Node.js` stdlib only) + spec-faithful Modbus TCP demo device (`Python 3` stdlib only) for running **Real Device** mode end-to-end from the browser.

## 1. Start the Demo Device (Modbus TCP on `127.0.0.1:1502`)

```bash
python3 bridge/modbus_server.py
```

Planted datastore:
- Holding registers: `HR0=0x1234`, `HR1=0x00FF`, `HR2=0x0000`, `HR3=0xABCD`
- Input registers: `IR0=0x1111`, `IR1=0x2222`
- Coils `0..7`: `1,0,1,1,0,0,1,0` (`0x4D` packed LSB-first)
- Discrete inputs `0..7`: `0,1,0,0,1,1,0,1`

## 2. Start the Local WebSocket-to-TCP Bridge (`ws://127.0.0.1:8765`)

```bash
node bridge/bridge.mjs
```

Optional flags:
- `--port 8765` — WebSocket listen port (always bound to `127.0.0.1`).
- `--log frames.jsonl` — append every relayed TX/RX frame as JSONL.
- `--allow-any-host` — allow connecting to non-LAN/non-localhost TCP hosts.

## 3. Run in PHANTOM-BOX

1. Connect a live Gemini API key on **Step 1 (Connect)**.
2. On **Step 2 (Briefing)**, switch **Target Type** to **Real Device (Bridge)**.
3. Verify `ws://127.0.0.1:8765` and `127.0.0.1:1502`, click **Test Bridge & Lock Target**, then **Start Investigation**.
4. After probing and `FINAL` frame commit, slam **MODEL FREEZE** to run the **Real-Device Referee** on fresh TCP connections for every task.
