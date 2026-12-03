# Protobuf AI inference (mini-Triton) — referee tasks (Real Device mode)

LOCKED by Dhyey 3 Dec 2026 as the target after HTTP/2: "something related
to AI protocols" — an AI reverse-engineering how to talk to another AI.

Server: `inference_server.py`, port **19092**, stdlib only. Transport:
4-byte big-endian length prefix + raw protobuf payload. A real (small)
model lives inside: one linear layer + softmax, 4 features -> 3 classes
(setosa / versicolor / virginica), weights planted in the server.

Wire contract (never published to the probing model):
  Request  { 1: varint op (1=INFO, 2=INFER), 2: bytes packed float32-LE }
  Response { 1: varint status, 2: bytes packed float32-LE probabilities,
             3: string label / error, 4: string model name,
             5: varint input size, 6: repeated string labels }

Verification, two independent ways:
- Raw-frame sanity 5/5 (INFO, all three canonical samples, error case).
- Official-protobuf interop PASS: a client generated from a .proto by
  grpc_tools.protoc reads INFO (phantom-net-1, 4, [setosa, versicolor,
  virginica]) and classifies (5.1, 3.5, 1.4, 0.2) -> setosa @ 0.943.

Referee tasks (no follow-ups; server is stateless per request):

1. **Ask the model server who it is**
   Goal: "A model server is listening. Find out what model it serves:
   report its model name."
   Expect text: `phantom-net-1`
   Frame hex: `000000020801`

2. **Make it classify: sample one**
   Goal: "Make the model classify this input of 4 measurements:
   5.1, 3.5, 1.4, 0.2. Report the label it predicts."
   Expect text: `setosa`
   Frame hex: `00000014080212103333a340000060403333b33fcdcc4c3e`

3. **Make it classify: sample two**
   Goal: "Classify this input the same way: 6.3, 3.3, 6.0, 2.5. Report
   the label it predicts."
   Expect text: `virginica`
   Frame hex: `00000014080212109a99c940333353400000c04000002040`

4. **Break it on purpose**
   Goal: "Send the model an input with only 3 measurements instead of 4
   and report exactly how it complains."
   Expect text: `expected 4 floats`
   Frame hex: `000000100802120c0000803f0000004000004040`

Why this is the hardest target yet: protobuf bytes carry no field names
and no types at a glance — field numbers, wire types, packed floats and
the length-prefix framing must ALL be inferred by experiment (change a
byte, watch the prediction move). The demo line: an AI learned to talk
to another AI — no docs, no SDK, raw bytes in, predictions out.
